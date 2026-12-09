import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";
import { KnowledgeAcceptanceStore } from "../knowledge/acceptance.js";
import { KnowledgeBindingRegistry } from "../knowledge/bindings.js";
import type { KnowledgeBinding, PublicationBatch } from "../knowledge/contracts.js";
import { publicationManifestHash } from "../knowledge/contracts.js";
import { KnowledgeObjectStore } from "../knowledge/objects.js";
import { KnowledgeObservationService } from "../knowledge/observation.js";
import { KnowledgeSearchIndex } from "../knowledge/search-index.js";
import { PublishJournal } from "../knowledge/wiki/publish-journal.js";
import { MarkdownWikiPublisher, type PublishStepHook } from "../knowledge/wiki/publisher-markdown.js";
import { ReviewStore } from "../knowledge/wiki/review-store.js";
import { imageAssetPath } from "../knowledge/image-publication.js";
import { localViewerIdentity } from "./identity.js";
import { registerWikiRoutes, type WikiRouteDeps } from "./wiki.js";
import { KnowledgeAuditStore } from "../knowledge/audit-store.js";
import { createAgentPublisher } from "../knowledge/wiki/decide.js";
import type { CuratorJob } from "../knowledge/curator-jobs.js";

interface WikiFixture {
	root: string;
	vault: string;
	app: FastifyInstance;
	binding: KnowledgeBinding;
	acceptanceId: string;
	acceptance: KnowledgeAcceptanceStore;
	objects: KnowledgeObjectStore;
	reviews: ReviewStore;
	journal: PublishJournal;
	searchIndex: KnowledgeSearchIndex;
	publisherCalls: string[];
	audit: KnowledgeAuditStore;
	chatOriginJob: { job?: CuratorJob };
	deps: WikiRouteDeps;
}

async function wikiFixture(opts?: { now?: () => number; realPublisher?: boolean; stepHook?: PublishStepHook }): Promise<WikiFixture> {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), "pt-wiki-route-")));
	const vault = path.join(root, "vault");
	await mkdir(vault);
	await writeFile(path.join(vault, "a.md"), "# Accepted\n");
	const ownerId = localViewerIdentity().user.id;
	const bindings = new KnowledgeBindingRegistry(path.join(root, "state"));
	const binding = await bindings.create({ ownerId, name: "Wiki", description: "Test", rootPath: vault });
	const objects = new KnowledgeObjectStore(path.join(root, "objects"));
	const blob = await objects.put(await readFile(path.join(vault, "a.md")));
	const acceptance = new KnowledgeAcceptanceStore(path.join(root, "acceptance"));
	await acceptance.adopt(binding.id, [{ relativePath: "a.md", contentHash: blob.hash, acceptedBy: ownerId }], 0);
	const acceptanceId = Object.values((await acceptance.getSnapshot(binding.id)).entries)[0]!.acceptanceId;
	const observation = new KnowledgeObservationService(acceptance, { objects });
	const reviews = new ReviewStore(path.join(root, "reviews"), opts?.now);
	const journal = new PublishJournal(path.join(root, "operations"), opts?.now);
	const searchIndex = new KnowledgeSearchIndex(path.join(root, "index-cache"), objects);
	const audit = new KnowledgeAuditStore(path.join(root, "audit"));
	const chatOriginJob: { job?: CuratorJob } = {};
	const publisherCalls: string[] = [];
	const publisher = opts?.realPublisher
		? new MarkdownWikiPublisher({
			bindings, reviews, journal, acceptance, observation, objects, searchIndex,
			operationsDir: path.join(root, "operations"),
			...(opts.stepHook ? { stepHook: opts.stepHook } : {}),
		})
		: {
			onApproved: async (batch: PublicationBatch) => {
				publisherCalls.push(batch.id);
				return { accepted: true, note: "stub" };
			},
		};
	const deps: WikiRouteDeps = {
		bindings, objects, reviews, publisher, publications: journal, audit,
		curatorJobs: { get: async (id: string) => chatOriginJob.job?.id === id ? chatOriginJob.job : undefined },
	};
	const app = Fastify();
	registerWikiRoutes(app, deps);
	return { root, vault, app, binding, acceptanceId, acceptance, objects, reviews, journal, searchIndex, publisherCalls, audit, chatOriginJob, deps };
}

let directBatchSeq = 0;

/** 直接登记一个合法候选批次（字节入对象库，manifestHash 回填）。 */
async function registerBatchDirect(fixture: WikiFixture,
	files: Array<{ targetPath: string; content: string; operation?: "create" | "update" }>): Promise<PublicationBatch> {
	directBatchSeq += 1;
	const batch: PublicationBatch = {
		id: `direct-batch-${directBatchSeq}`,
		revision: 1,
		bindingId: fixture.binding.id,
		manifestHash: "",
		rootIdentity: fixture.binding.rootIdentity,
		files: await Promise.all(files.map(async (file) => {
			const blob = await fixture.objects.put(Buffer.from(file.content, "utf8"));
			const operation = file.operation ?? "create";
			return {
				targetPath: file.targetPath,
				operation,
				expectedHashOrAbsent: operation === "create" ? null :
					createHash("sha256").update("# Accepted\n").digest("hex"),
				candidateHash: blob.hash,
			};
		})),
		sourceSnapshots: ["snapshot-direct"],
		bindingRevision: 1,
		trustRevision: 1,
		dependencyGroups: [files.map((file) => file.targetPath)],
		validationReceipt: "{}",
		compilerVersion: "test-compiler",
		status: "candidate",
	};
	batch.manifestHash = publicationManifestHash(batch);
	await fixture.reviews.registerCandidate(batch, localViewerIdentity().user.id);
	return batch;
}

const reviewBody = (batch: PublicationBatch, overrides: Record<string, unknown> = {}) => ({
	operationId: `review-${batch.id}`,
	decision: "approve",
	manifestHash: batch.manifestHash,
	reviewedFiles: batch.files.map((file) => file.targetPath),
	...overrides,
});

test("图片审核接口返回固定原图元数据和bytes，未入批次/跨归属/撤权访问拒绝", async () => {
	const f = await wikiFixture();
	try {
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=", "base64");
		const image = await f.objects.put(png), assetPath = imageAssetPath(image.hash, "image/png");
		const page = await f.objects.put(Buffer.from(`---\nsources: [image-source]\n---\n![original](../../${assetPath})\n`));
		const batch: PublicationBatch = { id: "image-api", revision: 1, bindingId: f.binding.id, manifestHash: "", rootIdentity: f.binding.rootIdentity, bindingRevision: 1, trustRevision: 1, sourceSnapshots: [image.hash], compilerVersion: "test", status: "candidate", validationReceipt: JSON.stringify({ sources: [{ id: "image-source", kind: "image", mediaType: "image/png", originalHash: image.hash }] }), files: [
			{ kind: "image", targetPath: assetPath, mediaType: "image/png", sourceIds: ["image-source"], operation: "create", expectedHashOrAbsent: null, candidateHash: image.hash },
			{ targetPath: "facts/nested/page.md", operation: "create", expectedHashOrAbsent: null, candidateHash: page.hash },
		], dependencyGroups: [[assetPath, "facts/nested/page.md"]] };
		batch.manifestHash = publicationManifestHash(batch);
		await f.reviews.registerCandidate(batch, localViewerIdentity().user.id);
		const base = `/api/wiki/batches/${batch.id}`;
		const file = await f.app.inject(`${base}/file?path=${encodeURIComponent(assetPath)}`);
		assert.equal(file.statusCode, 200); assert.deepEqual(file.json(), { kind: "image", path: assetPath, operation: "create", sourceIds: ["image-source"], candidate: { hash: image.hash, mediaType: "image/png", base64: png.toString("base64") }, baseline: null });
		const raw = await f.app.inject(`${base}/assets?path=${encodeURIComponent(assetPath)}`); assert.equal(raw.statusCode, 200); assert.deepEqual(raw.rawPayload, png);
		assert.equal(raw.headers["x-content-type-options"], "nosniff");
		const unrelated = await f.objects.put(Buffer.concat([png, Buffer.from("private-other")]));
		assert.equal((await f.app.inject(`${base}/assets?path=${encodeURIComponent(imageAssetPath(unrelated.hash, "image/png"))}`)).statusCode, 404);
		const other = { ...batch, id: "other-owner" }; other.manifestHash = publicationManifestHash(other); await f.reviews.registerCandidate(other, "other");
		assert.equal((await f.app.inject(`/api/wiki/batches/other-owner/assets?path=${encodeURIComponent(assetPath)}`)).statusCode, 404);
		await new KnowledgeBindingRegistry(path.join(f.root, "state")).revoke(localViewerIdentity().user.id, f.binding.id, f.binding.bindingRevision);
		assert.equal((await f.app.inject(`${base}/assets?path=${encodeURIComponent(assetPath)}`)).statusCode, 404);
	} finally { await f.app.close(); }
});

test("wiki 审核路由：列表/详情/文件 diff → approve 全流程与幂等", async () => {
	const fixture = await wikiFixture();
	const registered = await registerBatchDirect(fixture, [
		{ targetPath: "Daily/2026-09-28.md", content: `---\nsources:\n  - ${fixture.acceptanceId}\n---\n# Daily\n`, operation: "create" },
		{ targetPath: "a.md", content: `---\nsources:\n  - ${fixture.acceptanceId}#a.md\n---\n# Updated\n`, operation: "update" },
	]);
	const list = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches" });
	assert.equal(list.statusCode, 200);
	const summaries = list.json().batches as Array<{ id: string; status: string; revision: number; fileCount: number }>;
	assert.equal(summaries.length, 1);
	assert.equal(summaries[0]!.id, registered.id);
	assert.equal(summaries[0]!.status, "pending_review");
	assert.equal(summaries[0]!.revision, 1);
	assert.equal(summaries[0]!.fileCount, 2);
	const detail = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${summaries[0]!.id}` });
	assert.equal(detail.statusCode, 200);
	const detailBody = detail.json();
	assert.match(detailBody.manifestHash, /^[a-f0-9]{64}$/);
	assert.equal(Date.parse(detailBody.reviewDeadline) - Date.parse(detailBody.enteredReviewAt), 24 * 60 * 60 * 1000);
	const batch = detailBody.batch as PublicationBatch;
	assert.deepEqual(batch.files.map((file) => `${file.operation}:${file.targetPath}`), ["create:Daily/2026-09-28.md", "update:a.md"]);
	const created_file = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}/file?path=${encodeURIComponent("Daily/2026-09-28.md")}` });
	assert.equal(created_file.statusCode, 200);
	assert.equal(created_file.json().baseline, null);
	const createdKinds = (created_file.json().hunks as Array<{ lines: Array<{ kind: string }> }>).flatMap((h) => h.lines).map((line) => line.kind);
	assert.ok(createdKinds.includes("add") && !createdKinds.includes("del"), "create 无基线，diff 只增不删");
	const updated = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}/file?path=a.md` });
	assert.equal(updated.statusCode, 200);
	assert.equal(updated.json().baseline.content, "# Accepted\n");
	const kinds = (updated.json().hunks as Array<{ lines: Array<{ kind: string }> }>).flatMap((h) => h.lines).map((line) => line.kind);
	assert.ok(kinds.includes("del") && kinds.includes("add"));
	const approve = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) });
	assert.equal(approve.statusCode, 200);
	assert.equal(approve.json().status, "approved");
	assert.equal(approve.json().batch.status, "approved");
	assert.equal(approve.json().replayed, false);
	assert.equal(approve.json().decision.revision, batch.revision);
	assert.ok(approve.json().publishRequestedAt);
	assert.deepEqual(fixture.publisherCalls, [batch.id]);
	const decided = await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 });
	assert.equal(decided.events.filter((event) => event.kind === "review.approved").length, 1);
	assert.equal(decided.events.find((event) => event.kind === "review.approved")?.channel, "review_page");
	assert.deepEqual(decided.events.find((event) => event.kind === "review.approved")?.reviewedFiles, batch.files.map((file) => file.targetPath));
	const replay = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) });
	assert.equal(replay.statusCode, 200);
	assert.equal(replay.json().replayed, true);
	assert.equal(fixture.publisherCalls.length, 2);
	assert.equal((await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 })).events.filter((event) => event.kind === "review.approved").length, 1);
	const again = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { operationId: "review-again" }) });
	assert.equal(again.statusCode, 409);
	assert.equal(await readFile(path.join(fixture.vault, "a.md"), "utf8"), "# Accepted\n");
	assert.equal((await fixture.acceptance.getSnapshot(fixture.binding.id)).acceptanceRevision, 1);
	await fixture.app.close();
});

test("会话内确认：origin 必须对上产生该批次的整理任务，审计记录 chat 通道", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "notes/chat.md", content: "# Chat\n" }]);
	fixture.chatOriginJob.job = { id: "chat-job", ownerId: localViewerIdentity().user.id, targetBindingId: fixture.binding.id,
		candidateBatchId: batch.id, origin: { sessionId: "session-chat", windowId: "window-chat" } } as unknown as CuratorJob;
	const foreign = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`,
		payload: reviewBody(batch, { origin: { sessionId: "session-other", jobId: "chat-job" } }) });
	assert.equal(foreign.statusCode, 400);
	const unknownJob = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`,
		payload: reviewBody(batch, { origin: { sessionId: "session-chat", jobId: "missing-job" } }) });
	assert.equal(unknownJob.statusCode, 400);
	assert.equal((await fixture.reviews.get(batch.id))?.status, "pending_review");
	assert.equal((await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 })).total, 0);
	const approved = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`,
		payload: reviewBody(batch, { origin: { sessionId: "session-chat", jobId: "chat-job" } }) });
	assert.equal(approved.statusCode, 200);
	const events = (await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 })).events;
	const decision = events.find((event) => event.kind === "review.approved");
	assert.equal(decision?.channel, "chat");
	assert.equal(decision?.sessionId, "session-chat");
	assert.equal(decision?.windowId, "window-chat");
	assert.equal(decision?.jobId, "chat-job");
	assert.equal(decision?.actorKind, "user");
	assert.equal(decision?.manifestHash, batch.manifestHash);
	await fixture.app.close();
});

test("模型代批：以 agent 身份批准并发布，审计不伪装成人工审核", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "notes/agent.md", content: "# Agent\n" }]);
	const calls: string[] = [];
	const publish = createAgentPublisher({ reviews: fixture.reviews, publications: fixture.journal, audit: fixture.audit,
		publisher: { onApproved: async (frozen) => { calls.push(frozen.id); return { accepted: true }; } } });
	const job = { id: "job-agent", ownerId: localViewerIdentity().user.id, targetBindingId: fixture.binding.id,
		candidateBatchId: batch.id, agentId: "manager", origin: { sessionId: "session-agent", windowId: "window-agent" } } as unknown as CuratorJob;
	const result = await publish(job, "整理完成，来源已核对");
	assert.deepEqual(calls, [batch.id]);
	assert.equal(result.publish?.accepted, true);
	const events = (await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 })).events;
	const approved = events.find((event) => event.kind === "review.approved");
	assert.equal(approved?.actorKind, "agent");
	assert.equal(approved?.actorId, "manager");
	assert.equal(approved?.channel, "chat");
	assert.equal(approved?.sessionId, "session-agent");
	assert.equal(approved?.windowId, "window-agent");
	assert.equal(approved?.jobId, "job-agent");
	assert.deepEqual(approved?.reviewedFiles, batch.files.map((file) => file.targetPath));
	await publish(job);
	assert.equal(calls.length, 2);
	assert.equal((await fixture.audit.list({ ownerId: localViewerIdentity().user.id, batchId: batch.id, limit: 20, offset: 0 })).events.filter((event) => event.kind === "review.approved").length, 1);
	await fixture.app.close();
});

test("wiki 审核路由：reject 与审核防伪造校验", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "notes/a.md", content: "# A\n" }]);
	const forged = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { manifestHash: "d".repeat(64) }) });
	assert.equal(forged.statusCode, 409);
	const rotating = await registerBatchDirect(fixture, [{ targetPath: "notes/rot.md", content: "# R1\n" }]);
	const rotated = { ...rotating, validationReceipt: "{\"rotated\":true}", manifestHash: "" };
	rotated.manifestHash = publicationManifestHash(rotated);
	await fixture.reviews.registerCandidate(rotated, localViewerIdentity().user.id);
	const stale = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${rotating.id}/reviews`, payload: reviewBody(rotating) });
	assert.equal(stale.statusCode, 409);
	const partial = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { reviewedFiles: ["notes/a.md", "notes/missing.md"] }) });
	assert.equal(partial.statusCode, 409);
	const other = await registerBatchDirect(fixture, [{ targetPath: "notes/b.md", content: "# B\n" }]);
	const cross = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { manifestHash: other.manifestHash }) });
	assert.equal(cross.statusCode, 409);
	const bad = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: { decision: "approve" } });
	assert.equal(bad.statusCode, 400);
	const rejected = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { decision: "reject" }) });
	assert.equal(rejected.statusCode, 200);
	assert.equal(rejected.json().status, "rejected");
	assert.equal(rejected.json().publish, undefined, "reject 不触发发布挂载点");
	assert.equal(fixture.publisherCalls.length, 0);
	const decided = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch, { operationId: "review-post-reject" }) });
	assert.equal(decided.statusCode, 409);
	await fixture.app.close();
});

test("wiki 审核路由：归属、未知批次与 list 过滤", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "notes/a.md", content: "# A\n" }]);
	const unknownDetail = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches/nope" });
	assert.equal(unknownDetail.statusCode, 404);
	const unknownFile = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}/file?path=not-in-batch.md` });
	assert.equal(unknownFile.statusCode, 404);
	const unknownReview = await fixture.app.inject({ method: "POST", url: "/api/wiki/batches/nope/reviews", payload: reviewBody(batch) });
	assert.equal(unknownReview.statusCode, 404);
	const all = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches" });
	assert.equal((all.json().batches as unknown[]).length, 1);
	const filtered = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches?bindingId=${fixture.binding.id}` });
	assert.equal((filtered.json().batches as unknown[]).length, 1);
	const empty = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?bindingId=other-binding" });
	assert.equal((empty.json().batches as unknown[]).length, 0);
	await fixture.app.close();
});

test("wiki 审核路由：24 小时审核窗超期 → conflict，决定被拒并提示重新整理", async () => {
	let now = Date.parse("2026-09-28T00:00:00Z");
	const fixture = await wikiFixture({ now: () => now });
	const batch = await registerBatchDirect(fixture, [{ targetPath: "notes/a.md", content: "# A\n" }]);
	const fresh = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}` });
	assert.equal(fresh.json().status, "pending_review");
	now += 25 * 60 * 60 * 1000;
	const expired = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}` });
	assert.equal(expired.statusCode, 200);
	assert.equal(expired.json().status, "conflict");
	assert.equal(expired.json().batch.status, "conflict");
	assert.equal(expired.json().conflictReason, "review_window_expired", "超期成因必须外露，前端才能显示「已过期」而不是「冲突」");
	const decision = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) });
	assert.equal(decision.statusCode, 409);
	assert.equal(decision.json().code, "expired");
	assert.match(decision.json().error, /重新编译|重新整理/);
	assert.equal(fixture.publisherCalls.length, 0);
	await fixture.app.close();
});

test("wiki 发布 e2e：approve → published → 磁盘/账本/索引/查询一致", async () => {
	const fixture = await wikiFixture({ realPublisher: true });
	const updatedContent = `---\nsources:\n  - ${fixture.acceptanceId}#a.md\n---\n# Updated\n`;
	const batch = await registerBatchDirect(fixture, [
		{ targetPath: "Daily/2026-09-28.md", content: `---\nsources:\n  - ${fixture.acceptanceId}\n---\n# Daily\n`, operation: "create" },
		{ targetPath: "a.md", content: updatedContent, operation: "update" },
	]);
	const approve = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) });
	assert.equal(approve.statusCode, 200);
	assert.equal(approve.json().status, "published");
	assert.equal(approve.json().publish.accepted, true);
	assert.match(approve.json().publish.note, /已发布 2 个文件/);
	assert.equal(await readFile(path.join(fixture.vault, "a.md"), "utf8"), updatedContent);
	assert.match(await readFile(path.join(fixture.vault, "Daily", "2026-09-28.md"), "utf8"), /# Daily/);
	const ledger = await fixture.acceptance.getSnapshot(fixture.binding.id);
	assert.equal(ledger.acceptanceRevision, 2);
	const entries = Object.values(ledger.entries);
	assert.equal(entries.find((entry) => entry.relativePath === "a.md")!.contentHash, createHash("sha256").update(updatedContent).digest("hex"));
	assert.ok(entries.some((entry) => entry.relativePath === "Daily/2026-09-28.md"));
	const index = await fixture.searchIndex.load(fixture.binding.id, ledger);
	assert.ok(index.notesByPath.has("Daily/2026-09-28.md"));
	const list = await fixture.app.inject({ method: "GET", url: `/api/wiki/publications?bindingId=${fixture.binding.id}` });
	assert.equal(list.statusCode, 200);
	const publications = list.json().publications as Array<{ id: string; state: string; batchId: string; committedGroups: number }>;
	assert.equal(publications.length, 1);
	assert.equal(publications[0]!.state, "published");
	assert.equal(publications[0]!.batchId, batch.id);
	assert.equal(publications[0]!.committedGroups, 1);
	const operation = await fixture.app.inject({ method: "GET", url: `/api/wiki/publications/${publications[0]!.id}` });
	assert.equal(operation.statusCode, 200);
	const files = operation.json().files as Array<{ targetPath: string; status: string; receipts: Array<{ step: string }>; beforeImageRef: string | null }>;
	const updated = files.find((file) => file.targetPath === "a.md")!;
	assert.equal(updated.status, "applied");
	assert.deepEqual(updated.receipts.map((receipt) => receipt.step), ["preflight", "before_image", "write", "verify"]);
	assert.ok(updated.beforeImageRef);
	assert.equal(files.find((file) => file.targetPath === "Daily/2026-09-28.md")!.status, "applied");
	await fixture.app.close();
});

test("wiki 发布 e2e：审核后外部改动 → 预读冲突整批中止，磁盘与账本不动", async () => {
	const fixture = await wikiFixture({ realPublisher: true });
	const batch = await registerBatchDirect(fixture, [
		{ targetPath: "a.md", content: `---\nsources:\n  - ${fixture.acceptanceId}#a.md\n---\n# Updated\n`, operation: "update" },
	]);
	await writeFile(path.join(fixture.vault, "a.md"), "# External\n");
	const approve = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) });
	assert.equal(approve.statusCode, 200);
	assert.equal(approve.json().status, "conflict");
	assert.equal(approve.json().publish.accepted, true);
	assert.match(approve.json().publish.note, /未写入任何字节/);
	assert.equal(await readFile(path.join(fixture.vault, "a.md"), "utf8"), "# External\n", "外部改动原样保留");
	assert.equal((await fixture.acceptance.getSnapshot(fixture.binding.id)).acceptanceRevision, 2, "真实外部编辑自动同步，冲突候选没有发布");
	assert.equal(Object.values((await fixture.acceptance.getSnapshot(fixture.binding.id)).entries)[0]!.contentHash, createHash("sha256").update("# External\n").digest("hex"));
	const list = await fixture.app.inject({ method: "GET", url: `/api/wiki/publications?bindingId=${fixture.binding.id}` });
	const publications = list.json().publications as Array<{ id: string; state: string }>;
	assert.equal(publications.length, 1);
	assert.equal(publications[0]!.state, "conflict");
	const operation = await fixture.app.inject({ method: "GET", url: `/api/wiki/publications/${publications[0]!.id}` });
	const files = operation.json().files as Array<{ targetPath: string; status: string; error?: string }>;
	assert.equal(files[0]!.status, "conflict");
	assert.match(files[0]!.error ?? "", /基线/);
	assert.match(operation.json().stopReason, /未写入任何字节/);
	assert.equal(operation.json().conflictReason, "publish_preflight");
	const requireUsable = fixture.deps.bindings.requireUsable.bind(fixture.deps.bindings);
	fixture.deps.bindings.requireUsable = async (owner, id) => ({ ...await requireUsable(owner, id), schemaRef: {
		format: "teams-schema", id: "changed", revision: 2, hash: "a".repeat(64),
	} });
	const diagnosed = await fixture.app.inject({ method: "GET", url: `/api/wiki/publications/${publications[0]!.id}` });
	assert.equal(diagnosed.statusCode, 200);
	assert.match(diagnosed.json().currentContextChanges.join("；"), /结构已更新/);
	assert.equal(diagnosed.json().stopReason, operation.json().stopReason);
	assert.equal((await fixture.journal.get(publications[0]!.id))!.stopReason, operation.json().stopReason);
	const missing = await fixture.app.inject({ method: "GET", url: "/api/wiki/publications/nope" });
	assert.equal(missing.statusCode, 404);
	await fixture.app.close();
});

test("wiki 审核：批准 hook 失败后同 operation 重放能恢复发布，不重复审核决定", async () => {
	const fixture = await wikiFixture({ realPublisher: true });
	const batch = await registerBatchDirect(fixture, [{ targetPath: "retry.md", content: "# Retry\n" }]);
	const publisher = fixture.deps.publisher!;
	let calls = 0;
	fixture.deps.publisher = { onApproved: async (frozen, decision) => {
		calls++;
		if (calls === 1) throw new Error("dispatch unavailable");
		return publisher.onApproved(frozen, decision);
	} };
	const request = { method: "POST" as const, url: `/api/wiki/batches/${batch.id}/reviews`, payload: reviewBody(batch) };
	const first = await fixture.app.inject(request);
	assert.equal(first.json().status, "approved");
	assert.equal(first.json().publish.accepted, false);
	const replay = await fixture.app.inject(request);
	assert.equal(replay.json().replayed, true);
	assert.equal(replay.json().status, "published");
	assert.equal((await fixture.reviews.decisionsFor(batch.id)).length, 1);
	await fixture.app.inject(request);
	assert.equal(calls, 2);
	assert.equal((await fixture.journal.list()).length, 1);
	await fixture.app.close();
});

test("wiki 审核列表：跨库分页真实总数、过滤计数，撤销授权不泄漏，离线历史保留", async () => {
	const fixture = await wikiFixture();
	const registry = new KnowledgeBindingRegistry(path.join(fixture.root, "state"));
	const ownerId = localViewerIdentity().user.id;
	const secondVault = path.join(fixture.root, "second-vault");
	await mkdir(secondVault);
	const second = await registry.create({ ownerId, name: "Second", description: "test", rootPath: secondVault });
	const first = await registerBatchDirect(fixture, [{ targetPath: "first.md", content: "# First\n" }]);
	await registerBatchDirect({ ...fixture, binding: second }, [{ targetPath: "second.md", content: "# Second\n" }]);
	await registerBatchDirect(fixture, [{ targetPath: "third.md", content: "# Third\n" }]);
	const list = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?status=pending&limit=1&offset=1" });
	assert.equal(list.json().batches.length, 1);
	assert.equal(list.json().filteredTotal, 3);
	assert.equal(list.json().pendingCount, 3);
	assert.ok(list.json().batches[0].bindingName);
	const query = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?q=Second&limit=1" });
	assert.equal(query.json().filteredTotal, 1);
	assert.equal(query.json().pendingCount, 3);
	await registry.revoke(ownerId, fixture.binding.id, 1);
	const visible = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?limit=1" });
	assert.equal(visible.json().filteredTotal, 1);
	assert.equal(visible.json().pendingCount, 1);
	assert.equal(visible.json().batches[0].bindingName, "Second");
	assert.equal((await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${first.id}` })).statusCode, 404);
	assert.equal((await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${first.id}/reviews`, payload: reviewBody(first) })).statusCode, 404);
	await import("node:fs/promises").then(({ rename }) => rename(secondVault, `${secondVault}-offline`));
	const offline = await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?limit=1" });
	assert.equal(offline.json().pendingCount, 1);
	assert.equal(offline.json().batches[0].bindingAvailability, "offline");
	assert.equal((await fixture.app.inject({ method: "GET", url: "/api/wiki/batches?offset=-1" })).statusCode, 400);
	await fixture.app.close();
});

test("wiki 审核详情：对象引用与候选字节 hash 不匹配时拒绝展示", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "corrupt.md", content: "# Visible\n" }]);
	batch.files[0]!.candidateHash = "a".repeat(64);
	batch.manifestHash = publicationManifestHash(batch);
	await fixture.reviews.registerCandidate(batch, localViewerIdentity().user.id);
	const response = await fixture.app.inject({ method: "GET", url: `/api/wiki/batches/${batch.id}/file?path=corrupt.md` });
	assert.equal(response.statusCode, 409);
	assert.equal(response.json().code, "candidate_unavailable");
	await fixture.app.close();
});

test("wiki审核：未读文件也可拒绝，receipt不伪造全量已阅", async () => {
	const fixture = await wikiFixture();
	const batch = await registerBatchDirect(fixture, [{ targetPath: "reject.md", content: "# No\n" }]);
	const response = await fixture.app.inject({ method: "POST", url: `/api/wiki/batches/${batch.id}/reviews`,
		payload: reviewBody(batch, { decision: "reject", reviewedFiles: [] }) });
	assert.equal(response.statusCode, 200);
	assert.equal(response.json().status, "rejected");
	assert.deepEqual(response.json().decision.reviewedFiles, []);
	assert.equal(fixture.publisherCalls.length, 0);
	await fixture.app.close();
});

test("关闭冲突：幂等、持久化、需处理计数归零且历史完整；未知状态拒绝关闭", async () => {
	const f = await wikiFixture();
	try {
		const batch = await registerBatchDirect(f, [{ targetPath: "close.md", content: "# Candidate\n" }]);
		const decision = await f.reviews.decide({ batchId: batch.id, actorId: localViewerIdentity().user.id, operationId: "approve-before-conflict", decision: "approve", manifestHash: batch.manifestHash, reviewedFiles: ["close.md"] });
		const operation = (await f.journal.begin({ batch, ownerId: localViewerIdentity().user.id, actorId: localViewerIdentity().user.id, reviewId: decision.decision.id, idempotencyKey: decision.decision.id })).record;
		await f.journal.setRunning(operation.id); await f.reviews.markPublishing(batch.id);
		await f.journal.settle(operation.id, "unknown"); await f.reviews.settlePublish(batch.id, "conflict", "publish_uncertain");
		const body = { operationId: "close-conflict-one", manifestHash: batch.manifestHash };
		const url = `/api/wiki/batches/${encodeURIComponent(batch.id)}/close-conflict`;
		assert.equal((await f.app.inject({ method: "POST", url, payload: body })).statusCode, 409);
		await f.journal.settle(operation.id, "conflict");
		assert.equal((await f.app.inject({ method: "POST", url, payload: { ...body, manifestHash: "0".repeat(64) } })).statusCode, 409);
		const closed = await f.app.inject({ method: "POST", url, payload: body }); assert.equal(closed.statusCode, 200);
		assert.ok(closed.json().conflictClosure.closedAt);
		const replay = await f.app.inject({ method: "POST", url, payload: body }); assert.equal(replay.statusCode, 200);
		assert.equal(replay.json().conflictClosure.closedAt, closed.json().conflictClosure.closedAt);
		const needs = (await f.app.inject({ method: "GET", url: `/api/wiki/batches?bindingId=${f.binding.id}&status=needs_action` })).json();
		assert.equal(needs.needsActionCount, 0); assert.equal(needs.filteredTotal, 0); assert.equal(needs.processedCount, 1);
		const processed = (await f.app.inject({ method: "GET", url: `/api/wiki/batches?bindingId=${f.binding.id}&status=processed` })).json();
		assert.equal(processed.batches[0].id, batch.id); assert.ok(processed.batches[0].conflictClosure);
		assert.equal((await f.journal.get(operation.id))!.state, "conflict"); assert.equal((await f.reviews.decisionsFor(batch.id))[0]!.decision, "approve");
		assert.deepEqual((await f.reviews.get(batch.id))!.batch.files, batch.files);
		assert.equal((await f.app.inject({ method: "POST", url: "/api/wiki/batches/not-owned/close-conflict", payload: body })).statusCode, 404);
	} finally { await f.app.close(); }
});
