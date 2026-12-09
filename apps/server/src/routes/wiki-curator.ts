import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { localViewerIdentity } from "./identity.js";
import type { CuratorJob, CuratorJobStore, WikiCuratorService } from "../knowledge/curator-jobs.js";
import { curatorJobFeedback } from "../knowledge/curator-jobs.js";
import type { StoredReviewBatch, ReviewStore } from "../knowledge/wiki/review-store.js";
import type { KnowledgeObjectStore } from "../knowledge/objects.js";
import type { KnowledgeBindingRegistry } from "../knowledge/bindings.js";
import type { TeamsStore } from "../store/teams.js";
import type { UploadInput } from "../store/uploads.js";
import type { PublishJournal, StoredPublishOperation } from "../knowledge/wiki/publish-journal.js";
import type { WikiRevisionService } from "../knowledge/wiki/revision-service.js";
import type { KnowledgeAuditStore } from "../knowledge/audit-store.js";

export type TaskDisplayStatus = "queued" | "running" | "submitting" | "pending" | "approved" | "publishing" | "published" | "rejected" | "returned" | "conflict" | "partial" | "closed" | "nochanges" | "failed" | "cancelled" | "unavailable";
const taskGroups = ["all", "active", "pending", "ended", "failed"] as const;
export function inTaskGroup(status: TaskDisplayStatus, group: string): boolean {
	return group === "all" || ({ active: ["queued", "running", "submitting", "approved", "publishing"], pending: ["pending"], ended: ["published", "rejected", "closed", "nochanges", "cancelled"], failed: ["failed", "returned", "conflict", "partial", "unavailable"] } as Record<string, string[]>)[group]?.includes(status) === true;
}

/** Presentation only. ReviewStore is settled by Publisher, never by this view. */
export function curatorTaskView(job: CuratorJob, review?: StoredReviewBatch, bindingName = "知识库", publication?: StoredPublishOperation) {
	const record = review && review.ownerId === job.ownerId && review.batch.bindingId === job.targetBindingId && review.batch.id === job.candidateBatchId && (!job.frozenCandidate || job.frozenCandidate.manifestHash === review.batch.manifestHash) ? review : undefined;
	let displayStatus: TaskDisplayStatus = job.status === "pending_review" ? "unavailable" : job.status === "no_changes" ? "nochanges" : job.status === "needs_attention" ? "failed" : job.status;
	if (record) displayStatus = ({ candidate: "unavailable", pending_review: "pending", approved: "approved", publishing: "publishing", published: "published", rejected: "rejected", returned: "returned", conflict: record.conflictClosure ? "closed" : "conflict", partial: "partial" } as const)[record.status];
	const published = record && publication && publication.ownerId === job.ownerId && publication.bindingId === job.targetBindingId && publication.batchId === record.batch.id && publication.manifestHash === record.batch.manifestHash ? publication : undefined;
	if (published && ["approved","publishing","published","partial","conflict"].includes(record!.status) && !record!.conflictClosure) displayStatus = ({queued:"approved",running:"publishing",published:"published",partial:"partial",conflict:"conflict",unknown:"unavailable"} as const)[published.state];
	const sources = job.sources ?? [];
	const source = sources.find(s => s.kind === "text" && s.origin?.channel !== "agent_task") ?? sources.find(s => s.kind !== "text");
	const title = (source?.title || `${bindingName}资料整理`).replace(/^#+\s*/, "").replace(/\s+/g, " ").slice(0, 48);
	const files = record?.batch.files.map(file => ({ path: file.targetPath, operation: file.operation, publicationStatus: published?.files.find(p => p.targetPath === file.targetPath && p.candidateHash === file.candidateHash && p.operation === file.operation)?.status, kind: file.kind === "image" ? "image" as const : "markdown" as const,
		title: /(^|\/)index\.md$/i.test(file.targetPath) ? "知识库首页" : /(^|\/)log\.md$/i.test(file.targetPath) ? "整理记录" : file.targetPath.split("/").at(-1)!.replace(/\.md$/i, ""),
		category: file.kind === "image" ? "attachment" : /(^|\/)(index|log)\.md$/i.test(file.targetPath) ? "directory" : "note" })) ?? [];
	const count = (operation: string) => files.filter(f => f.category === "note" && f.operation === operation).length;
	return { title, bindingName, displayStatus, activityAt: [job.updatedAt,record?.updatedAt,published?.updatedAt].filter((v): v is string => Boolean(v)).sort().at(-1) ?? job.createdAt,
		publication: published ? {id:published.id,state:published.state,finishedAt:published.finishedAt,applied:published.files.filter(file=>file.status === "applied").length,total:published.files.length} : undefined,
		result: record ? { added: count("create"), updated: count("update"), deleted: count("delete"), directories: files.filter(f => f.category === "directory").length, attachments: files.filter(f => f.category === "attachment").length } : undefined,
		review: record ? { status: record.status, updatedAt: record.updatedAt, enteredReviewAt: record.enteredReviewAt, decidedAt: record.decidedAt, conflictReason: record.conflictReason, files,
			feedback: record.returnRequest?.feedback, revisionJobId: record.returnRequest?.jobId, newBatchId: record.returnRequest?.newBatchId } : undefined,
		parentBatchId: job.revision?.parentBatchId, retryOf: job.retryOf };
}

function presentJob(job: CuratorJob, review?: StoredReviewBatch, bindingName?: string, publication?: StoredPublishOperation) {
	return { ...curatorTaskView(job, review, bindingName, publication), id: job.id, operationId: job.operationId, targetBindingId: job.targetBindingId, agentId: job.agentId,
		task: job.task, ...curatorJobFeedback(job), candidateBatchId: job.candidateBatchId, diagnostics: job.diagnostics,
		canRetryRegistration: job.failureCode === "candidate_registration_failed" && Boolean(job.frozenCandidate),
		origin: job.origin, sources: job.sources, createdAt: job.createdAt, updatedAt: job.updatedAt };
}

export function registerWikiCuratorRoutes(app: FastifyInstance, deps: {
	service: WikiCuratorService; jobs: CuratorJobStore; reviews: ReviewStore;
	objects: KnowledgeObjectStore; bindings: KnowledgeBindingRegistry;
	teams: TeamsStore;
	revisions?: WikiRevisionService; publications?: Pick<PublishJournal, "list">;
	audit?: Pick<KnowledgeAuditStore, "append">;
}) {
	const owner = () => localViewerIdentity().user.id;
	const visible = async (bindingId: string) => (await deps.bindings.list(owner())).some((binding) => binding.id === bindingId);
	const readReview = async (job: CuratorJob) => {
		const record = job.candidateBatchId ? await deps.reviews.get(job.candidateBatchId) : undefined;
		if (!record || record.ownerId !== job.ownerId || record.batch.bindingId !== job.targetBindingId) return undefined;
		return record.status === "returned" && deps.revisions ? { ...record, returnRequest: await deps.revisions.followup(record) } : record;
	};
	app.post<{ Params: { id: string }; Body: { operationId?: string; manifestHash?: string; feedback?: string; reviewedFiles?: string[]; origin?: { sessionId?: string; windowId?: string } } }>("/api/wiki/batches/:id/revisions", async (req, reply) => {
		const record = await deps.reviews.get(req.params.id), body = req.body;
		if (!record || record.ownerId !== owner() || !await visible(record.batch.bindingId)) return reply.code(404).send({ error: "审核批次不存在" });
		if (!deps.revisions) return reply.code(422).send({ error: "退回修改能力尚未装配" });
		if (!body || typeof body.operationId !== "string" || typeof body.manifestHash !== "string" || typeof body.feedback !== "string" || !Array.isArray(body.reviewedFiles)) return reply.code(400).send({ error: "退回修改参数无效" });
		let originRef: { sessionId: string; windowId?: string; jobId: string } | undefined;
		if (body.origin !== undefined) {
			const origin = body.origin;
			if (!origin || typeof origin !== "object" ||
				(origin.sessionId !== undefined && (typeof origin.sessionId !== "string" || !origin.sessionId.trim() || origin.sessionId.length > 200)) ||
				(origin.windowId !== undefined && (typeof origin.windowId !== "string" || !origin.windowId.trim() || origin.windowId.length > 200)))
				return reply.code(400).send({ error: "origin 参数无效" });
			if (origin.sessionId) {
				let receipt: { jobId?: string } = {};
				try { receipt = JSON.parse(record.batch.validationReceipt) as { jobId?: string }; } catch { /* Non-curator receipt. */ }
				const job = receipt.jobId ? await deps.jobs.get(receipt.jobId) : undefined;
				if (!job || job.ownerId !== owner() || job.candidateBatchId !== record.batch.id || job.origin?.sessionId !== origin.sessionId)
					return reply.code(400).send({ error: "会话来源与该候选批次不一致" });
				originRef = { sessionId: origin.sessionId, ...(job.origin.windowId ? { windowId: job.origin.windowId } : {}), jobId: job.id };
			}
		}
		try {
			const result = await deps.revisions.request({ batchId: record.batch.id, actorId: owner(), operationId: body.operationId,
				manifestHash: body.manifestHash, feedback: body.feedback, reviewedFiles: body.reviewedFiles });
			let auditWarning: string | undefined;
			if (deps.audit) {
				try {
					await deps.audit.append({
						dedupeKey: `knowledge:return:${record.batch.id}:${body.operationId}`,
						kind: "review.returned", ownerId: owner(), actorId: owner(), actorKind: "user",
						channel: originRef ? "chat" : "review_page",
						bindingId: record.batch.bindingId, batchId: record.batch.id, jobId: originRef?.jobId,
						manifestHash: record.batch.manifestHash, decision: "return", reviewedFiles: body.reviewedFiles,
						...(originRef ? { sessionId: originRef.sessionId, ...(originRef.windowId ? { windowId: originRef.windowId } : {}) } : {}),
						files: record.batch.files.map((file) => ({ path: file.targetPath, operation: file.operation,
							candidateHash: file.candidateHash ?? null, baselineHash: file.expectedHashOrAbsent ?? null })),
						summary: `退回修订：${record.batch.files.length} 项候选`,
						details: { newJobId: result.job.id, feedbackLength: body.feedback.length, feedbackHash: createHash("sha256").update(body.feedback).digest("hex") },
					});
				} catch { auditWarning = "退回已受理，但审计写入失败"; }
			}
			return reply.code(202).send({ job: presentJob(result.job), replayed: result.replayed, ...(auditWarning ? { auditWarning } : {}) });
		} catch (error) { return reply.code((error as { code?: string }).code === "invalid_input" ? 400 : 409).send({ error: error instanceof Error ? error.message : "退回修改失败" }); }
	});
	app.post<{ Body: { operationId?: string; bindingId?: string; agentId?: string; task?: string; material?: string; uploads?: UploadInput[] } }>("/api/wiki/curator-jobs", { bodyLimit: 30 * 1024 * 1024 }, async (req, reply) => {
		const body = req.body;
		if (!body || typeof body.operationId !== "string" || typeof body.bindingId !== "string" || typeof body.task !== "string" || (body.agentId !== undefined && typeof body.agentId !== "string"))
			return reply.code(400).send({ error: "请填写目标知识库、整理指令和 operationId" });
		if (body.material !== undefined && (typeof body.material !== "string" || body.material.length > 100_000 || (!body.material.trim() && !body.uploads?.length))) return reply.code(400).send({ error: "请提供资料内容或附件，文字最多十万字" });
		try {
			const result = await deps.service.create({ operationId: body.operationId, bindingId: body.bindingId, agentId: body.agentId ?? "wiki", task: body.task, ...(body.material !== undefined ? { sourceText: body.material } : {}), uploads: body.uploads, ownerId: owner() });
			return reply.code(202).send({ job: presentJob(result.job), replayed: result.replayed });
		} catch (error) {
			const message = error instanceof Error ? error.message : "整理请求失败";
			return reply.code(message.includes("operationId 已用于") ? 409 : 400).send({ error: message });
		}
	});
	app.get<{ Querystring: { bindingId?: string; q?: string; group?: string; since?: string; limit?: string; offset?: string } }>("/api/wiki/curator-jobs", async (req, reply) => {
		const { bindingId, q = "", group = "all", since, limit: rawLimit = "25", offset: rawOffset = "0" } = req.query;
		if (!taskGroups.includes(group as typeof taskGroups[number]) || q.length > 200 || !/^\d+$/.test(rawLimit) || !/^\d+$/.test(rawOffset) || Number(rawLimit) < 1 || Number(rawLimit) > 100 || !Number.isSafeInteger(Number(rawOffset)) || (since && !Number.isFinite(Date.parse(since)))) return reply.code(400).send({error: "任务筛选参数无效"});
		const limit = Number(rawLimit), offset = Number(rawOffset);
		const bindings = new Map((await deps.bindings.list(owner())).map(binding => [binding.id,binding]));
		const authorized = (await deps.jobs.list(owner())).filter(job => bindings.has(job.targetBindingId) && (!bindingId || job.targetBindingId === bindingId));
		const publications = await deps.publications?.list() ?? [];
		const jobs = await Promise.all(authorized.map(async job => presentJob(job, await readReview(job), bindings.get(job.targetBindingId)?.name, publications.filter(p=>p.ownerId===owner() && p.bindingId===job.targetBindingId && p.batchId===job.candidateBatchId).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0])));
		const scoped = jobs.filter(job => (!since || Date.parse(job.activityAt) >= Date.parse(since)) && `${job.title} ${job.bindingName} ${job.executionMode === "worker" ? "对话" : "添加资料"}`.toLowerCase().includes(q.trim().toLowerCase()));
		const counts = Object.fromEntries(taskGroups.map(key => [key, scoped.filter(job => inTaskGroup(job.displayStatus,key)).length]));
		const filtered = scoped.filter(job => inTaskGroup(job.displayStatus,group)).sort((a,b) => b.activityAt.localeCompare(a.activityAt) || a.id.localeCompare(b.id));
		return { jobs: filtered.slice(offset,offset+limit), total: filtered.length, counts, offset, limit };
	});
	app.get<{ Params: { id: string } }>("/api/wiki/curator-jobs/:id", async (req, reply) => {
		const job = await deps.jobs.get(req.params.id);
		if (!job || job.ownerId !== owner() || !await visible(job.targetBindingId)) return reply.code(404).send({ error: "整理任务不存在" });
		const bindings = await deps.bindings.list(owner());
		const publications = await deps.publications?.list() ?? [];
		const view = presentJob(job, await readReview(job), bindings.find(binding => binding.id === job.targetBindingId)?.name, publications.filter(p=>p.ownerId===owner() && p.bindingId===job.targetBindingId && p.batchId===job.candidateBatchId).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))[0]);
		const source = (job.sources ?? []).find(item => item.kind === "text" && item.ownerId === owner());
		let material: string | undefined, materialUnavailable = false;
		if (source?.textHash) { try { material = (await deps.objects.get(source.textHash)).toString("utf8"); } catch { materialUnavailable = true; } }
		return { job: { ...view, material, materialUnavailable, materialIsRequest: source?.origin?.channel === "agent_task" } };
	});
	app.post<{ Params: { id: string } }>("/api/wiki/curator-jobs/:id/cancel", async (req, reply) => {
		const job = await deps.jobs.get(req.params.id);
		if (!job || job.ownerId !== owner() || !await visible(job.targetBindingId)) return reply.code(404).send({ error: "整理任务不存在" });
		try { return { job: presentJob(await deps.service.cancel(owner(), job.id)) }; }
		catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "整理任务不能取消" }); }
	});
	app.post<{ Params: { id: string }; Body: { operationId?: string } }>("/api/wiki/curator-jobs/:id/retry", async (req, reply) => {
		const job = await deps.jobs.get(req.params.id);
		if (!job || job.ownerId !== owner() || !await visible(job.targetBindingId)) return reply.code(404).send({ error: "整理任务不存在" });
		if (typeof req.body?.operationId !== "string") return reply.code(400).send({ error: "重试需要operationId" });
		try {
			const outcome = await deps.service.retry(owner(), job.id, req.body.operationId);
			return reply.code(202).send({ job: presentJob(outcome.job), replayed: outcome.replayed });
		} catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : "整理任务不能重试" }); }
	});
	app.get<{ Params: { id: string } }>("/api/wiki/batches/:id/sources", async (req, reply) => {
		const record = await deps.reviews.get(req.params.id);
		if (!record || record.ownerId !== owner() || !await visible(record.batch.bindingId)) return reply.code(404).send({ error: "审批记录不存在" });
		let receipt: { jobId?: string } = {};
		try { receipt = JSON.parse(record.batch.validationReceipt) as { jobId?: string }; } catch { /* Non-curator receipt. */ }
		const job = receipt.jobId ? await deps.jobs.get(receipt.jobId) : undefined;
		if (!job || job.ownerId !== owner() || job.candidateBatchId !== record.batch.id || job.targetBindingId !== record.batch.bindingId) return { sources: [], origin: null };
		const sources = await Promise.all([...job.sources, ...(job.historicalSources ?? [])].map(async (source) => ({ ...source,
			...(source.textHash ? { content: (await deps.objects.get(source.textHash)).toString("utf8") } : {}),
			...(source.kind === "image" || source.kind === "pdf" ? { base64: (await deps.objects.get(source.originalHash)).toString("base64") } : {}) })));
		for (const source of job.historicalAcceptedSources ?? []) {
			sources.push({ id: source.id, ownerId: job.ownerId, kind: "markdown", title: `历史采纳来源：${source.path}`, mediaType: "text/markdown", byteSize: 0,
				originalHash: source.hash, textHash: source.hash, status: "ready", locations: [], warnings: ["只保留既有页面引用；不代表本次模型读取了该正文"], createdAt: job.createdAt,
				content: (await deps.objects.get(source.hash)).toString("utf8") });
		}
		return { sources, origin: job.origin ? { ...job.origin, sessionAvailable: Boolean(await deps.teams.contextForSession(job.origin.sessionId)) } : null };
	});
}
