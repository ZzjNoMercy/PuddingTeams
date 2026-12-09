import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import { DomainError, sendDomainError } from "../platform/domain-error.js";
import type { KnowledgeBindingRegistry } from "../knowledge/bindings.js";
import { withKnowledgeMutation, type WikiPublisher } from "../knowledge/contracts.js";
import { diffNoteContent } from "../knowledge/note-diff.js";
import type { KnowledgeObjectStore } from "../knowledge/objects.js";
import { REVIEW_WINDOW_MS, ReviewStore, ReviewStoreError, type StoredReviewBatch } from "../knowledge/wiki/review-store.js";
import { toPublishOperation, type PublishJournal } from "../knowledge/wiki/publish-journal.js";
import { localViewerIdentity } from "./identity.js";
import { assertImageAssetBytes, assertImageBatchIntegrity } from "../knowledge/image-publication.js";
import { KnowledgeAuditError, type KnowledgeAuditStore } from "../knowledge/audit-store.js";
import type { CuratorJobStore } from "../knowledge/curator-jobs.js";
import { assertConflictResolution, conflictResolutionBlock, decideAndPublish, publicationContextChanges } from "../knowledge/wiki/decide.js";

export interface WikiRouteDeps {
	revisions?: { followup(record: StoredReviewBatch): Promise<StoredReviewBatch["returnRequest"]> };
	bindings: Pick<KnowledgeBindingRegistry, "requireUsable" | "list">;
	objects: Pick<KnowledgeObjectStore, "get">;
	reviews: ReviewStore;
	/** 发布挂载点：approve 落账后回调；缺省为记录意图的 stub。 */
	publisher?: WikiPublisher;
	/** 发布操作日志：publications 查询路由的事实源。 */
	publications: PublishJournal;
	/** 统一审计账本；缺省时审核仍可进行，只是没有对话/审核通道证据链。 */
	audit?: Pick<KnowledgeAuditStore, "append">;
	/** 会话内确认的归属校验：审计通道必须能对上产生该批次的整理任务。 */
	curatorJobs?: Pick<CuratorJobStore, "get">;
}

const defaultWikiPublisher: WikiPublisher = {
	onApproved: async () => ({ accepted: true, note: "发布链路未接入，批次保持 approved 待发布" }),
};

class WikiRouteError extends DomainError<"invalid_input" | "not_found" | "capability_unavailable" | "conflict" | "state_conflict" | "candidate_unavailable" | "expired"> {}

const sendWikiError = (reply: FastifyReply, error: unknown) =>
	sendDomainError(reply, error, { fallbackStatus: 409, fallbackCode: "conflict" });

interface ReviewRequestBody {
	operationId?: string;
	decision?: string;
	manifestHash?: string;
	reviewedFiles?: string[];
	/** 会话内确认时由客户端声明来源；必须与该批次的整理任务来源一致，只影响审计通道。 */
	origin?: { sessionId?: string; windowId?: string; jobId?: string };
}

function presentBatch(record: StoredReviewBatch) {
	return {
		id: record.batch.id,
		bindingId: record.batch.bindingId,
		status: record.status,
		revision: record.revision,
		manifestHash: record.batch.manifestHash,
		fileCount: record.batch.files.length,
		enteredReviewAt: record.enteredReviewAt,
		reviewDeadline: new Date(Date.parse(record.enteredReviewAt) + REVIEW_WINDOW_MS).toISOString(),
		...(record.decidedAt ? { decidedAt: record.decidedAt } : {}),
		...(record.decisionId ? { decisionId: record.decisionId } : {}),
		...(record.publishRequestedAt ? { publishRequestedAt: record.publishRequestedAt } : {}),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		...(record.conflictReason ? { conflictReason: record.conflictReason } : {}),
		...(record.conflictClosure ? { conflictClosure: record.conflictClosure } : {}),
	};
}

/** Wiki 候选审核与发布查询路由。 */
export function registerWikiRoutes(app: FastifyInstance, deps: WikiRouteDeps): void {
	const ownerId = () => localViewerIdentity().user.id;

	app.get<{ Querystring: { bindingId?: string; status?: string; q?: string; limit?: string; offset?: string } }>("/api/wiki/batches", async (req, reply) => {
		try {
			const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
			const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
			const groups: Record<string, readonly string[]> = {
				pending: ["pending_review"],
				needs_action: ["candidate", "approved", "publishing", "partial", "conflict"],
				processed: ["published", "rejected", "returned"],
			};
			const allowed = new Set([...Object.values(groups).flat(), "pending", "needs_action", "processed", "all"]);
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 ||
				(req.query.status && !allowed.has(req.query.status)) || (req.query.q?.length ?? 0) > 500) {
				throw new WikiRouteError("invalid_input", "invalid review filters or pagination");
			}
			const visibleBindings = new Map((await deps.bindings.list(ownerId())).map((binding) => [binding.id, binding]));
			const records = (await deps.reviews.list()).filter((record) => record.ownerId === ownerId() &&
				visibleBindings.has(record.batch.bindingId) && (!req.query.bindingId || record.batch.bindingId === req.query.bindingId));
			const inGroup = (record: StoredReviewBatch, group: string) => group === "processed" ? Boolean(record.conflictClosure) || groups.processed!.includes(record.status) :
				!record.conflictClosure && (groups[group] ?? [group]).includes(record.status);
			const count = (group: string) => records.filter(record => inGroup(record, group)).length;
			const counts = { pendingCount: count("pending"), needsActionCount: count("needs_action"), processedCount: count("processed"), total: records.length };
			const query = req.query.q?.trim().toLocaleLowerCase();
			const status = req.query.status;
			const filtered = records.filter((record) => (!status || status === "all" ||
				inGroup(record, status)) && (!query ||
				[record.batch.id, visibleBindings.get(record.batch.bindingId)!.name, ...record.batch.files.map((file) => file.targetPath)]
					.some((value) => value.toLocaleLowerCase().includes(query))))
				.sort((a, b) => b.enteredReviewAt.localeCompare(a.enteredReviewAt) || a.batch.id.localeCompare(b.batch.id));
			const batches = filtered.slice(offset, offset + limit).map((record) => {
				const binding = visibleBindings.get(record.batch.bindingId)!;
				return { ...presentBatch(record), bindingName: binding.name, bindingAvailability: binding.availability,
					title: record.batch.files[0]?.targetPath ?? record.batch.id };
			});
			return { batches, filteredTotal: filtered.length, ...counts, limit, offset };
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});

	app.get<{ Params: { id: string } }>("/api/wiki/batches/:id", async (req, reply) => {
		try {
			const record = await deps.reviews.get(req.params.id);
			if (!record || record.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some((binding) => binding.id === record.batch.bindingId)) throw new WikiRouteError("not_found", "批次不存在");
			const request = deps.revisions ? await deps.revisions.followup(record) : record.returnRequest;
			const child = request && !deps.revisions ? (await deps.reviews.list()).find((candidate) => candidate.batch.parentBatchId === record.batch.id) : undefined;
			const conflictBlockedReason = record.status === "conflict" && !record.conflictClosure ? await conflictResolutionBlock(record, deps.publications) : undefined;
			return { ...presentBatch(record), batch: record.batch, ...(request ? { returnRequest: { ...request,
				...(child ? { newBatchId: child.batch.id } : {}) } } : {}), ...(conflictBlockedReason ? { conflictBlockedReason } : {}) };
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});

	app.post<{ Params: { id: string }; Body: { operationId: string; manifestHash: string } }>("/api/wiki/batches/:id/close-conflict", async (req, reply) => {
		try {
			const record = await deps.reviews.get(req.params.id);
			if (!record || record.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some(binding => binding.id === record.batch.bindingId)) throw new WikiRouteError("not_found", "审核批次不存在");
			const body = req.body;
			if (!body || typeof body.operationId !== "string" || typeof body.manifestHash !== "string") throw new WikiRouteError("invalid_input", "关闭冲突参数无效");
			const closed = await withKnowledgeMutation(record.batch.bindingId, async () => {
				const current = (await deps.reviews.get(record.batch.id))!;
				if (!current.conflictClosure) await assertConflictResolution(current, deps.publications);
				return deps.reviews.closeConflict({ ...body, batchId: current.batch.id, actorId: ownerId() });
			});
			return { ...presentBatch(closed), batch: closed.batch };
		} catch (error) { return sendWikiError(reply, error); }
	});

	app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/wiki/batches/:id/file", async (req, reply) => {
		try {
			const record = await deps.reviews.get(req.params.id);
			if (!record || record.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some((binding) => binding.id === record.batch.bindingId)) throw new WikiRouteError("not_found", "批次不存在");
			const targetPath = req.query.path ?? "";
			const file = record.batch.files.find((entry) => entry.targetPath === targetPath);
			if (!file) throw new WikiRouteError("not_found", "该文件不在批次内");
			if (!file.candidateHash) throw new WikiRouteError("candidate_unavailable", "批次文件缺少候选字节");
			const candidateBytes = await deps.objects.get(file.candidateHash).catch(() => null);
			if (!candidateBytes || createHash("sha256").update(candidateBytes).digest("hex") !== file.candidateHash) throw new WikiRouteError("candidate_unavailable", "候选字节缺失或已损坏");
			if (file.kind === "image") {
				await assertImageBatchIntegrity(record.batch, deps.objects);
				const mediaType = assertImageAssetBytes(file.targetPath, candidateBytes, file.mediaType);
				return { kind: "image", path: targetPath, operation: file.operation, sourceIds: file.sourceIds ?? [],
					candidate: { hash: file.candidateHash, mediaType, base64: candidateBytes.toString("base64") }, baseline: file.expectedHashOrAbsent ? { hash: file.expectedHashOrAbsent } : null };
			}
			let baseline: { content: string; hash: string } | null = null;
			if (file.expectedHashOrAbsent) {
				const baselineBytes = await deps.objects.get(file.expectedHashOrAbsent).catch(() => null);
				if (baselineBytes) baseline = { content: baselineBytes.toString("utf8"), hash: file.expectedHashOrAbsent };
			}
			const candidate = { content: candidateBytes.toString("utf8"), hash: file.candidateHash };
			const diff = diffNoteContent(baseline?.content ?? "", candidate.content);
			return { path: targetPath, operation: file.operation, candidate, baseline, hunks: diff.hunks, truncated: diff.truncated };
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});

	app.get<{ Params: { id: string }; Querystring: { path?: string } }>("/api/wiki/batches/:id/assets", async (req, reply) => {
		try {
			const record = await deps.reviews.get(req.params.id);
			if (!record || record.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some((binding) => binding.id === record.batch.bindingId)) throw new WikiRouteError("not_found", "批次不存在");
			const file = record.batch.files.find((file) => file.targetPath === req.query.path && file.kind === "image");
			if (!file?.candidateHash) throw new WikiRouteError("not_found", "图片不在固定候选内");
			await assertImageBatchIntegrity(record.batch, deps.objects);
			const bytes = await deps.objects.get(file.candidateHash), mediaType = assertImageAssetBytes(file.targetPath, bytes, file.mediaType);
			return reply.header("Content-Type", mediaType).header("X-Content-Type-Options", "nosniff").header("Cache-Control", "no-store").send(bytes);
		} catch (error) { return sendWikiError(reply, error); }
	});

	app.post<{ Params: { id: string }; Body: ReviewRequestBody }>("/api/wiki/batches/:id/reviews", async (req, reply) => {
		try {
			const body = req.body ?? {};
			const decision = body.decision;
			const reviewedFiles = Array.isArray(body.reviewedFiles) ? body.reviewedFiles : [];
			if ((decision !== "approve" && decision !== "reject") ||
				typeof body.manifestHash !== "string" || !/^[a-f0-9]{64}$/.test(body.manifestHash) ||
				(decision === "approve" && reviewedFiles.length === 0) || !Array.isArray(body.reviewedFiles) || reviewedFiles.some((file) => typeof file !== "string" || !file) ||
				(body.operationId !== undefined && (typeof body.operationId !== "string" || !body.operationId.trim() || body.operationId.length > 200))) {
				throw new WikiRouteError("invalid_input", "decision、manifestHash 与 reviewedFiles 必填（拒绝可为空，批准必须覆盖全部文件）");
			}
			const existing = await deps.reviews.get(req.params.id);
			if (!existing || existing.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some((binding) => binding.id === existing.batch.bindingId)) throw new WikiRouteError("not_found", "批次不存在");
			const origin = body.origin;
			if (origin !== undefined && (!origin || typeof origin !== "object" ||
				(origin.sessionId !== undefined && (typeof origin.sessionId !== "string" || !origin.sessionId.trim() || origin.sessionId.length > 200)) ||
				(origin.windowId !== undefined && (typeof origin.windowId !== "string" || !origin.windowId.trim() || origin.windowId.length > 200)) ||
				(origin.jobId !== undefined && (typeof origin.jobId !== "string" || !origin.jobId.trim() || origin.jobId.length > 200)))) {
				throw new WikiRouteError("invalid_input", "origin 参数无效");
			}
			let originRef: { sessionId: string; windowId?: string; jobId: string } | undefined;
			if (origin?.sessionId) {
				const job = origin.jobId ? await deps.curatorJobs?.get(origin.jobId) : undefined;
				if (!job || job.ownerId !== ownerId() || job.candidateBatchId !== existing.batch.id || job.origin?.sessionId !== origin.sessionId)
					throw new WikiRouteError("invalid_input", "会话来源与该候选批次不一致");
				originRef = { sessionId: origin.sessionId, ...(job.origin.windowId ? { windowId: job.origin.windowId } : {}), jobId: job.id };
			}
			let outcome;
			try {
				outcome = await decideAndPublish(
					{ reviews: deps.reviews, publisher: deps.publisher ?? defaultWikiPublisher, publications: deps.publications, audit: deps.audit },
					{ batchId: existing.batch.id, manifestHash: body.manifestHash!, decision, reviewedFiles,
						operationId: body.operationId?.trim() || randomUUID(),
						actor: { id: ownerId(), kind: "user" }, channel: originRef ? "chat" : "review_page",
						...(originRef ? { sessionId: originRef.sessionId, ...(originRef.windowId ? { windowId: originRef.windowId } : {}), jobId: originRef.jobId } : {}) });
			} catch (error) {
				if (error instanceof ReviewStoreError && error.code === "expired") {
					throw new WikiRouteError("expired", "审核窗口已超期（24 小时），批次已转入 conflict，请重新整理后再审");
				}
				if (error instanceof ReviewStoreError && error.code === "not_found") throw new WikiRouteError("not_found", "批次不存在");
				if (error instanceof ReviewStoreError && (error.code === "conflict" || error.code === "invalid_input")) {
					throw new WikiRouteError("state_conflict", "审核与当前批次不一致（批次已变化、已有审核决定或文件覆盖不完整），请刷新后重试");
				}
				if (error instanceof KnowledgeAuditError) throw new WikiRouteError("state_conflict", "审核已记录，但审计写入失败；请用同一操作重试");
				throw error;
			}
			return { ...presentBatch(outcome.record), batch: outcome.record.batch, decision: outcome.decision, replayed: outcome.replayed,
				...(outcome.publish ? { publish: outcome.publish } : {}), ...(outcome.auditWarning ? { auditWarning: outcome.auditWarning } : {}) };
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});

	app.get<{ Querystring: { bindingId?: string } }>("/api/wiki/publications", async (req, reply) => {
		try {
			const visibleBindings = new Set((await deps.bindings.list(ownerId())).map((binding) => binding.id));
			const records = (await deps.publications.list())
				.filter((record) => record.ownerId === ownerId() && visibleBindings.has(record.bindingId) && (!req.query.bindingId || record.bindingId === req.query.bindingId));
			return {
				publications: records.map((record) => ({
					id: record.id,
					batchId: record.batchId,
					bindingId: record.bindingId,
					state: record.state,
					journalRef: record.journalRef,
					fileCount: record.files.length,
					committedGroups: record.committedGroups.length,
					createdAt: record.createdAt,
					updatedAt: record.updatedAt,
					...(record.finishedAt ? { finishedAt: record.finishedAt } : {}),
				})),
			};
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});

	app.get<{ Params: { id: string } }>("/api/wiki/publications/:id", async (req, reply) => {
		try {
			const record = await deps.publications.get(req.params.id);
			if (!record || record.ownerId !== ownerId() || !(await deps.bindings.list(ownerId())).some((binding) => binding.id === record.bindingId)) throw new WikiRouteError("not_found", "发布操作不存在");
			const review = await deps.reviews.get(record.batchId);
			let currentContextChanges: string[] = [];
			if (record.state === "conflict" && review?.ownerId === ownerId()) {
				try {
					const binding = await deps.bindings.requireUsable(ownerId(), record.bindingId);
					currentContextChanges = await publicationContextChanges(review.batch, binding);
				} catch { currentContextChanges = ["当前无法访问或确认知识库，请检查连接和授权"]; }
			}
			return { ...toPublishOperation(record), bindingId: record.bindingId, files: record.files, committedGroups: record.committedGroups,
				...(record.stopReason ? { stopReason: record.stopReason } : {}),
				...(review?.conflictReason ? { conflictReason: review.conflictReason } : {}), currentContextChanges,
				createdAt: record.createdAt, updatedAt: record.updatedAt, ...(record.finishedAt ? { finishedAt: record.finishedAt } : {}) };
		} catch (error) {
			return sendWikiError(reply, error);
		}
	});
}
