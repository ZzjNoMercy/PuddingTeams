import { createHash } from "node:crypto";
import path from "node:path";
import { defineTool, type AgentSession } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { curatorJobFeedback, type CuratorJob, type CuratorJobStore, type TaskDescriptor, type WikiCuratorService } from "./curator-jobs.js";
import { createCurationStatusTool, type CurationStatusSnapshot, type KnowledgeMountSurface } from "./runtime-service.js";
import { createTaskFileTools, TaskWorkspace } from "./task-files.js";
import type { DecideAndPublishResult } from "./wiki/decide.js";

type Pages = Parameters<WikiCuratorService["submit"]>[1];
type Input = Parameters<WikiCuratorService["requestSurface"]>[1];

interface TargetSlot {
	job: CuratorJob;
	workspace?: TaskWorkspace;
	timer?: ReturnType<typeof setTimeout>;
}

interface Host {
	listTasks(): Promise<CuratorJob[]>;
	resume(id: string, bindingId: string): Promise<CuratorJob>;
	jobs: CuratorJobStore;
	prepare(job: CuratorJob, modelRef?: string): Promise<CuratorJob>;
	submit(job: CuratorJob, pages: Pages, ids?: string[], evidence?: unknown[]): Promise<CuratorJob>;
	notify(job: CuratorJob): Promise<void>;
	/** 模型代批：同一审核账本，审计 actorKind=agent。 */
	approve(job: CuratorJob, reason?: string): Promise<DecideAndPublishResult>;
	/** 宿主是否装配了发布器；未装配时不延长模型轮次。 */
	canApprove(): boolean;
	/** 物化/复用本次任务目录（file as API）。 */
	task(job: CuratorJob): Promise<TaskDescriptor>;
	/** 一个任务组内每个目标库一个独立 Job（单库即长度为 1 的组）。 */
	createGroup(input: Parameters<WikiCuratorService["createGroup"]>[0]): ReturnType<WikiCuratorService["createGroup"]>;
	registerAbort(id: string, abort?: () => Promise<void>): void;
	readStatus(ownerId: string, jobId: string): Promise<CurationStatusSnapshot | undefined>;
	assertAuthority(job: CuratorJob): Promise<void>;
	invalidate(id: string, code?: string): void;
	timeoutMs: number;
}

const workspaceFromDescriptor = (descriptor: TaskDescriptor, bindingId: string): TaskWorkspace => {
	const target = descriptor.targets.find((entry) => entry.bindingId === bindingId);
	return new TaskWorkspace(target ? path.dirname(target.library) : path.join(descriptor.root, "targets", bindingId), { sourcesRoot: descriptor.sources });
};

/** The current chat Worker owns generation; the host owns immutable evidence and review. */
export function workerCurationSurface(surface: KnowledgeMountSurface, input: Input, host: Host): KnowledgeMountSurface {
	const slots = new Map<string, TargetSlot>();
	let activeGroup: { groupId: string; task: TaskDescriptor } | undefined;
	let groupPrep: Promise<{ groupId: string; jobs: CuratorJob[]; task: TaskDescriptor }> | undefined;
	let session: AgentSession | undefined;
	let stoppedReason: string | undefined;
	let publishExtensionUsed = false;

	const currentJobs = () => Promise.all([...slots.values()].map(async ({ job }) => await host.jobs.get(job.id) ?? job));
	const clearTimer = (bindingId: string) => {
		const slot = slots.get(bindingId);
		if (slot?.timer) { clearTimeout(slot.timer); slot.timer = undefined; }
	};
	const guard = async (signal?: AbortSignal) => {
		await surface.assertCurrent();
		if (signal?.aborted || stoppedReason) throw new Error(stoppedReason ?? "model_aborted");
	};
	const abortExecution = () => { void session?.abort().catch(() => undefined); };
	const stop = async (code: string) => {
		stoppedReason ??= code;
		for (const [bindingId, slot] of slots) {
			clearTimer(bindingId);
			host.invalidate(slot.job.id, stoppedReason);
		}
		for (const job of await currentJobs()) {
			if (job.status !== "running") continue;
			try {
				const stopped = await host.jobs.transition(job.id, ["running"], {
					status: code === "cancelled" ? "cancelled" : "failed", failureCode: code,
				});
				if (stopped) await host.notify(stopped).catch(() => undefined);
			} catch (error) {
				if ((await host.jobs.get(job.id))?.status === "running") throw error;
			}
		}
	};

	const contextTool = surface.tools.find(tool => tool.name === "knowledge_context");
	const context = contextTool && {
		...contextTool,
		execute: async (...args: Parameters<typeof contextTool.execute>) => {
			await surface.assertCurrent();
			const result = await contextTool.execute(...args);
			const block = result.content.find(entry => entry.type === "text");
			if (block?.type !== "text") return result;
			const payload = JSON.parse(block.text) as { mounts: Array<{ bindingId: string }> };
			const mounted = new Set(payload.mounts.map(mount => mount.bindingId));
			const jobs = (await host.listTasks()).filter(job => mounted.has(job.targetBindingId))
				.sort((a, b) => Number(["no_changes", "pending_review"].includes(a.status)) - Number(["no_changes", "pending_review"].includes(b.status)) || b.createdAt.localeCompare(a.createdAt));
			const sourceMessages = await input.listSourceMessages?.();
			await surface.assertCurrent();
			return {
				...result,
				content: [{
					type: "text" as const,
					text: JSON.stringify({
						...payload,
						sourceMessages,
						curationTasks: jobs.map(job => ({
							bindingId: job.targetBindingId, task: job.task, createdAt: job.createdAt, ...curatorJobFeedback(job),
							resumable: job.status === "failed" && job.failureCode === "server_restart" && !job.frozenCandidate,
						})),
					}),
				}],
			};
		},
	};

	const readMounts = async (toolCallId: string) => {
		if (!contextTool) throw new Error("本轮未挂载知识库");
		const result = await contextTool.execute(toolCallId, {}, undefined, undefined, {} as never);
		const block = result.content.find(entry => entry.type === "text");
		return block?.type === "text" ? JSON.parse(block.text).mounts as Array<{ bindingId: string; name?: string }> : [];
	};

	const prepare = defineTool({
		name: "knowledge_prepare_candidate", label: "准备知识候选",
		description: "把本轮素材冻结到任务组，并为每个目标库物化任务目录（只读 AGENTS.md/wiki.schema.json/task.md/sources，可写 library）。默认处理本轮挂载的全部知识库；bindingIds 可明确收窄。",
		parameters: Type.Object({
			bindingId: Type.Optional(Type.String()), task: Type.Optional(Type.String({ minLength: 1, maxLength: 20_000 })),
			jobId: Type.Optional(Type.String({ minLength: 1 })),
			sourceMessageIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 100 })),
			bindingIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8 })),
		}),
		execute: async (toolCallId, args, signal) => {
			await guard(signal);
			const mounts = await readMounts(toolCallId);
			const mounted = new Set(mounts.map((mount) => mount.bindingId));
			if (args.jobId) {
				const bindingId = args.bindingId;
				if (!bindingId) throw new Error("恢复中断任务需要 bindingId");
				if (!mounted.has(bindingId)) throw new Error("目标知识库不在本轮授权范围内");
				const resumed = await host.resume(args.jobId, bindingId);
				if (resumed.status !== "running") {
					return {
						content: [{ type: "text" as const, text: JSON.stringify({
							...curatorJobFeedback(resumed), groupId: resumed.groupId ?? resumed.id,
							targets: [{ bindingId, name: mounts.find((m) => m.bindingId === bindingId)?.name, jobId: resumed.id, status: resumed.status, ...(resumed.candidateBatchId ? { batchId: resumed.candidateBatchId } : {}) }],
						}) }],
						details: { jobId: resumed.id, groupId: resumed.groupId ?? resumed.id },
					};
				}
				const ready = await host.prepare(resumed);
				const task = await host.task(ready);
				slots.set(bindingId, { job: ready, workspace: workspaceFromDescriptor(task, bindingId) });
				activeGroup = { groupId: ready.groupId ?? ready.id, task };
				return {
					content: [{ type: "text" as const, text: JSON.stringify({
						...curatorJobFeedback(ready), groupId: activeGroup.groupId,
						targets: [{ bindingId, name: mounts.find((m) => m.bindingId === bindingId)?.name, jobId: ready.id, status: ready.status, ...(ready.candidateBatchId ? { batchId: ready.candidateBatchId } : {}) }],
						task,
					}) }],
					details: { jobId: ready.id, groupId: activeGroup.groupId },
				};
			}
			if (!args.task?.trim()) throw new Error("新任务需要整理要求");
			if (args.sourceMessageIds && !input.listSourceMessages) throw new Error("当前通道不支持选择历史消息素材");
			const requested = args.bindingIds?.length ? args.bindingIds : mounts.map((mount) => mount.bindingId);
			const bindingIds = [...new Set(requested)];
			if (!bindingIds.length) throw new Error("本轮没有挂载知识库");
			if (bindingIds.length > 8) throw new Error("一次最多处理 8 个目标库");
			if (bindingIds.some((id) => !mounted.has(id))) throw new Error("目标知识库不在本轮授权范围内");
			if (groupPrep) {
				const group = await groupPrep;
				const preparedIds = group.jobs.map((job) => job.targetBindingId).sort();
				if (JSON.stringify(preparedIds) !== JSON.stringify([...bindingIds].sort())) throw new Error("当前会话已准备另一组目标库");
				if (signal?.aborted || stoppedReason) throw new Error(stoppedReason ?? "model_aborted");
				const first = group.jobs[0]!;
				return {
					content: [{ type: "text" as const, text: JSON.stringify({
						...curatorJobFeedback(first), groupId: group.groupId,
						targets: group.jobs.map((job) => ({ bindingId: job.targetBindingId, name: mounts.find((m) => m.bindingId === job.targetBindingId)?.name, jobId: job.id, status: job.status, ...(job.candidateBatchId ? { batchId: job.candidateBatchId } : {}) })),
						task: group.task,
					}) }],
					details: { jobId: first.id, groupId: group.groupId },
				};
			}
			groupPrep = (async () => {
				const admitted = input.resolveSources ? await input.resolveSources(toolCallId, args.sourceMessageIds) : {
					sourceIds: input.sourceIds, operationId: input.operationId, windowId: input.windowId,
				};
				if (!admitted?.sourceIds?.length && !input.sourceText) throw new Error("本轮没有获准的用户素材");
				await surface.assertCurrent();
				const operationId = createHash("sha256").update(JSON.stringify(["worker-group", input.operationId, admitted?.operationId, ...bindingIds])).digest("hex");
				if (signal?.aborted || stoppedReason) {
					if (!stoppedReason) await stop("cancelled");
					throw new Error(stoppedReason ?? "model_aborted");
				}
				const created = await host.createGroup({
					ownerId: input.ownerId, operationId, bindingIds, agentId: "wiki", task: args.task!,
					...(input.sourceText ? { sourceText: input.sourceText } : {}),
					...(admitted?.sourceIds ? { sourceIds: admitted.sourceIds } : {}),
					origin: { sessionId: input.sessionId, windowId: admitted?.windowId ?? input.windowId, toolCallId, channel: "agent_task" },
				});
				for (const job of created.jobs) slots.set(job.targetBindingId, { job });
				if (signal?.aborted || stoppedReason) {
					if (!stoppedReason) stoppedReason = "cancelled";
					await stop(stoppedReason);
					throw new Error(stoppedReason);
				}
				const jobs: CuratorJob[] = [];
				const modelRef = session?.model ? `${session.model.provider}/${session.model.id}` : undefined;
				for (const job of created.jobs) {
					if (job.status !== "running") { jobs.push(job); continue; }
					host.registerAbort(job.id, async () => { abortExecution(); });
					const timer = setTimeout(() => { void stop("model_timeout").finally(abortExecution).catch(() => undefined); }, host.timeoutMs);
					slots.set(job.targetBindingId, { job, timer });
					const ready = await host.prepare(job, modelRef);
					slots.set(job.targetBindingId, { ...slots.get(job.targetBindingId), job: ready });
					jobs.push(ready);
					if (signal?.aborted || stoppedReason) {
						if (!stoppedReason) await stop("cancelled");
						throw new Error(stoppedReason ?? "model_aborted");
					}
				}
				let task: TaskDescriptor | undefined;
				for (const job of jobs) {
					const descriptor = await host.task(job);
					task ??= descriptor;
					const slot = slots.get(job.targetBindingId);
					if (slot) slot.workspace = workspaceFromDescriptor(descriptor, job.targetBindingId);
				}
				if (!task) throw new Error("任务目录未生成");
				activeGroup = { groupId: operationId, task };
				return { groupId: operationId, jobs, task };
			})();
			void groupPrep.catch(() => { groupPrep = undefined; });
			const group = await groupPrep;
			const first = group.jobs[0]!;
			return {
				content: [{ type: "text" as const, text: JSON.stringify({
					...curatorJobFeedback(first), groupId: group.groupId,
					targets: group.jobs.map((job) => ({ bindingId: job.targetBindingId, name: mounts.find((m) => m.bindingId === job.targetBindingId)?.name, jobId: job.id, status: job.status, ...(job.candidateBatchId ? { batchId: job.candidateBatchId } : {}) })),
					task: group.task,
				}) }],
				details: { jobId: first.id, groupId: group.groupId },
			};
		},
	});

	const resolveGroupJobs = async (): Promise<CuratorJob[]> => {
		if (groupPrep) return (await groupPrep).jobs;
		if (slots.size) return [...slots.values()].map((slot) => slot.job);
		const all = await host.listTasks();
		const latest = [...all].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
		if (!latest) return [];
		return latest.groupId ? all.filter((job) => job.groupId === latest.groupId) : [latest];
	};

	const submit = defineTool({
		name: "knowledge_submit_candidate", label: "提交审核候选",
		description: "扫描任务组内各目标库 library/ 中新增或修改的 Markdown 候选，逐库冻结并登记审核批次；正式库尚未修改。默认扫描全部目标库，bindingIds 可收窄。",
		parameters: Type.Object({
			bindingId: Type.Optional(Type.String()),
			bindingIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8 })),
			summary: Type.Optional(Type.String({ minLength: 1, maxLength: 2_000 })),
		}),
		execute: async (_toolCallId, args, signal) => {
			await guard(signal);
			let jobs = await resolveGroupJobs();
			if (args.bindingIds?.length) jobs = jobs.filter((job) => args.bindingIds!.includes(job.targetBindingId));
			if (args.bindingId) jobs = jobs.filter((job) => job.targetBindingId === args.bindingId);
			if (!jobs.length) throw new Error("没有可提交的任务组，请先调用 knowledge_prepare_candidate");
			const results: Array<Record<string, unknown>> = [];
			for (const job of jobs) {
				const slot = slots.get(job.targetBindingId) ?? { job };
				slots.set(job.targetBindingId, slot);
				try {
					const current = await host.jobs.get(job.id) ?? job;
					if (["pending_review", "no_changes"].includes(current.status)) {
						results.push({ bindingId: job.targetBindingId, jobId: job.id, status: current.status, ...(current.candidateBatchId ? { batchId: current.candidateBatchId } : {}) });
						continue;
					}
					if (!slot.workspace) slot.workspace = workspaceFromDescriptor(await host.task(job), job.targetBindingId);
					if (await slot.workspace.isSealed()) throw new Error("候选已提交；继续修改请开始新的整理任务");
					const scanned = await slot.workspace.scanPages();
					const pages = scanned.map(page => ({ path: page.path, content: page.content, reason: args.summary?.trim() || "按任务整理" }));
					const evidence = [...(surface.readEvidence?.() ?? []), ...(await slot.workspace.evidence())];
					const done = await host.submit(job, pages, surface.readSourceIds?.(), evidence);
					if (["pending_review", "no_changes"].includes(done.status)) await slot.workspace.seal();
					slot.job = done;
					clearTimer(job.targetBindingId);
					await host.notify(done).catch(() => undefined);
					results.push({
						bindingId: job.targetBindingId, jobId: done.id, status: done.status,
						...(done.candidateBatchId ? { batchId: done.candidateBatchId, reviewUrl: `/knowledge/review?batch=${encodeURIComponent(done.candidateBatchId)}` } : {}),
					});
				} catch (error) {
					results.push({ bindingId: job.targetBindingId, jobId: job.id, status: "error", error: error instanceof Error ? error.message : String(error) });
				}
			}
			const failures = results.filter((result) => result.status === "error");
			if (jobs.length === 1 && failures.length === 1) throw new Error(String(failures[0]!.error));
			const groupId = activeGroup?.groupId ?? jobs[0]?.groupId ?? jobs[0]?.id ?? "";
			return {
				content: [{ type: "text" as const, text: JSON.stringify({
					groupId, results,
					message: failures.length === 0 ? `已提交 ${results.length} 个目标库的候选；下一步逐库批准并发布。` : `${failures.length}/${results.length} 个目标库提交失败；按每项诊断修正后重新提交，已成功项不会重复冻结。`,
				}) }],
				details: { jobId: jobs[0]!.id, batchId: results.length === 1 ? results[0]?.batchId as string | undefined : undefined, groupId, status: failures.length ? "partial" : "submitted" },
			};
		},
	});

	const publishTask = defineTool({
		name: "knowledge_publish_task", label: "批准并发布任务候选",
		description: "以当前 Agent 身份逐库批准本会话待审核的候选并立即发布（单库传 batchId 或 bindingIds，多库可省略参数全部发布）。平台重验结构、来源与基线；只有 publish.accepted 且批次 published 才表示已入库。",
		parameters: Type.Object({
			batchId: Type.Optional(Type.String({ minLength: 1 })),
			bindingIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 8 })),
			reason: Type.Optional(Type.String({ minLength: 1, maxLength: 2_000 })),
		}),
		execute: async (_toolCallId, args, signal) => {
			await guard(signal);
			const jobs: CuratorJob[] = [];
			if (args.batchId) {
				const found = (await host.listTasks()).find((task) => task.candidateBatchId === args.batchId);
				if (!found) throw new Error("该候选不属于当前会话的整理任务");
				if (found.status !== "pending_review") throw new Error(`候选当前状态为 ${found.status}，不能批准发布`);
				jobs.push(found);
			} else {
				for (const job of await resolveGroupJobs()) {
					const current = await host.jobs.get(job.id) ?? job;
					if (current.status === "pending_review" && current.candidateBatchId && (!args.bindingIds?.length || args.bindingIds.includes(current.targetBindingId))) {
						jobs.push(current);
					}
				}
				if (!jobs.length) throw new Error("没有待审核的任务组候选");
			}
			const results: Array<Record<string, unknown>> = [];
			for (const job of jobs) {
				try {
					const result = await host.approve(job, args.reason);
					results.push({
						bindingId: job.targetBindingId, jobId: job.id, batchId: job.candidateBatchId, status: result.record.status,
						publish: result.publish ?? null, ...(result.auditWarning ? { auditWarning: result.auditWarning } : {}),
						reviewUrl: `/knowledge/review?batch=${encodeURIComponent(job.candidateBatchId!)}`,
					});
				} catch (error) {
					results.push({ bindingId: job.targetBindingId, jobId: job.id, batchId: job.candidateBatchId, status: "error", error: error instanceof Error ? error.message : String(error) });
				}
			}
			const failed = results.filter((result) => result.status === "error" || result.status !== "published");
			const groupId = activeGroup?.groupId ?? jobs[0]?.groupId ?? jobs[0]?.id ?? "";
			return {
				content: [{ type: "text" as const, text: JSON.stringify({
					groupId, results,
					message: failed.length ? `${failed.length}/${results.length} 个库未完成发布；不得把部分成功说成全部入库。` : `已发布 ${results.length} 个库的固定候选。`,
				}) }],
				details: { jobId: jobs[0]!.id, batchId: results.length === 1 ? jobs[0]!.candidateBatchId : undefined, groupId, status: failed.length ? "partial" : "published" },
			};
		},
	});

	const resolveWorkspace = (bindingId?: string): TaskWorkspace => {
		if (bindingId) {
			const workspace = slots.get(bindingId)?.workspace;
			if (!workspace) throw new Error("该知识库还没有任务目录，请先 prepare");
			return workspace;
		}
		const available = [...slots.values()].map((slot) => slot.workspace).filter((w): w is TaskWorkspace => Boolean(w));
		if (available.length === 1) return available[0]!;
		throw new Error(available.length === 0 ? "还没有任务目录，请先 prepare" : "存在多个任务目录，请指定 bindingId");
	};
	const taskTools = createTaskFileTools(resolveWorkspace, guard);

	return {
		...surface,
		fingerprint: createHash("sha256").update(JSON.stringify([surface.fingerprint, "wiki-worker-file-task-v2"])).digest("hex"),
		prompt: `${surface.prompt}\n你直接负责当前会话的知识整理。纯查询使用读取工具；新增、更新或整理先调用 knowledge_prepare_candidate 冻结素材和结构（默认覆盖全部挂载库，用户明确限制时才传 bindingIds），再在各目标库用 knowledge_task_ls/read/grep 查重、knowledge_task_write/edit 在 library/ 写 Markdown 候选，最后用 knowledge_submit_candidate 提交（后端逐库扫描变更文件，不传正文）。候选进入 pending_review 后调用 knowledge_publish_task 逐库批准并发布（允许部分成功）；只有 publish.accepted 且批次 published 才是入库成功，partial/conflict/失败如实说明并给出审核入口。续聊先用 knowledge_context 查看当前整理任务；恢复中断任务传 jobId，不把继续指令当新素材。自然语言声称完成不代替发布回执。`,
		tools: [
			...surface.tools.map(tool => tool.name === "knowledge_context" && context ? context : tool),
			prepare, ...taskTools, submit, publishTask,
			createCurationStatusTool(async () => ({ surface, ownerId: input.ownerId }), host.readStatus),
		],
		assertCurrent: async () => {
			await surface.assertCurrent();
			for (const job of await currentJobs()) {
				if (job.status === "running") await host.assertAuthority(job);
			}
		},
		workerExecution: {
			bind(active) { session = active; },
			async abort() { await stop("cancelled"); abortExecution(); },
			async shouldStop() {
				const jobs = await currentJobs();
				if (!jobs.length) return false;
				if (jobs.some(job => ["queued", "running", "submitting"].includes(job.status))) return false;
				if (jobs.some(job => job.status === "pending_review") && host.canApprove() && !publishExtensionUsed) {
					publishExtensionUsed = true;
					return false;
				}
				return true;
			},
			async finish(reason) {
				if (!slots.size) return undefined;
				try {
					await stop(reason);
					const jobs = await currentJobs();
					const success = jobs.every(job => ["pending_review", "no_changes"].includes(job.status));
					return {
						status: success ? "completed" as const : jobs.every(job => job.status === "cancelled") ? "cancelled" as const : "failed" as const,
						content: jobs.map(job => JSON.stringify(curatorJobFeedback(job))).join("\n"),
						...(!success ? { errorCode: jobs.find(job => !["pending_review", "no_changes"].includes(job.status))?.failureCode ?? "candidate_not_registered" } : {}),
					};
				} finally {
					for (const [bindingId, slot] of slots) {
						clearTimer(bindingId);
						host.registerAbort(slot.job.id);
						host.invalidate(slot.job.id);
					}
				}
			},
		},
	};
}
