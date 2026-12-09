import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TaskWorkspace, TaskWorkspaceError } from "./task-files.js";

const createWorkspace = async (): Promise<TaskWorkspace> => {
	const root = await mkdtemp(path.join(tmpdir(), "pt-task-"));
	const ws = new TaskWorkspace(root);
	await mkdir(ws.library, { recursive: true });
	await mkdir(ws.sources, { recursive: true });
	await ws.hostWrite("AGENTS.md", "# Rules\n", 0o444);
	await ws.hostWrite("sources/note.md", "source\n", 0o444);
	return ws;
};

test("候选只允许写 library 下的 Markdown，读取留证据且不能进入宿主私有区", async () => {
	const workspace = await createWorkspace();
	await workspace.write("library/wiki/a.md", "# A\n");
	assert.equal((await workspace.read("library/wiki/a.md")).content, "# A\n");
	assert.equal((await workspace.evidence()).length, 1);
	assert.equal((await workspace.list(".")).some((entry: { name: string }) => entry.name === "library"), true);
	await assert.rejects(workspace.write("sources/note.md", "x"), (error: unknown) => error instanceof TaskWorkspaceError && error.code === "read_only");
	await assert.rejects(workspace.write("AGENTS.md", "x"), (error: unknown) => error instanceof TaskWorkspaceError);
	await assert.rejects(workspace.write("library/a.txt", "x"), /Markdown/);
	await assert.rejects(workspace.read("../secret.md"), /越出|无效/);
	await assert.rejects(workspace.read(".host/reads.jsonl"), /宿主|无效/);
});

test("扫描只收 Markdown 并排序；符号链接拒绝", async () => {
	const workspace = await createWorkspace();
	await workspace.write("library/b.md", "# B\n");
	await workspace.write("library/a.md", "# A\n");
	await workspace.write("library/asset.png", "not-an-image").catch(() => undefined);
	assert.deepEqual((await workspace.scanPages()).map((page: { path: string }) => page.path), ["a.md", "b.md"]);
	await writeFile(path.join(path.dirname(workspace.root), `outside-${path.basename(workspace.root)}.md`), "outside\n");
	await symlink(path.join(path.dirname(workspace.root), `outside-${path.basename(workspace.root)}.md`), path.join(workspace.library, "escape.md"));
	await assert.rejects(workspace.scanPages(), /符号链接/);
});

test("超大候选与超量候选拒绝", async () => {
	const workspace = await createWorkspace();
	await workspace.write("library/huge.md", "x");
	await writeFile(path.join(workspace.library, "huge.md"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
	await assert.rejects(workspace.scanPages(), /超过 2 MiB/);
});

test("提交后封存，编辑要求唯一匹配，证据可重读", async () => {
	const workspace = await createWorkspace();
	await workspace.write("library/edit.md", "alpha beta alpha\n");
	await assert.rejects(workspace.edit("library/edit.md", "alpha", "gamma"), /多次/);
	await workspace.edit("library/edit.md", "beta", "BETA");
	assert.equal((await workspace.read("library/edit.md")).content, "alpha BETA alpha\n");
	await workspace.seal();
	await assert.rejects(workspace.write("library/edit.md", "late"), (error: unknown) => error instanceof TaskWorkspaceError && error.code === "sealed");
	assert.equal((await workspace.evidence()).length >= 2, true);
});

test("scanPages 跳过未改动基线：超过 100 篇基线只改 1 篇时只收集变更页", async () => {
	const workspace = await createWorkspace();
	const baseline: Record<string, { hash: string; length: number }> = {};
	const { createHash } = await import("node:crypto");
	for (let i = 0; i < 120; i++) {
		const rel = `notes/n-${String(i).padStart(3, "0")}.md`;
		const text = `# Note ${i}\ncontent\n`;
		await workspace.hostWrite(`library/${rel}`, text, 0o644);
		baseline[rel] = { hash: createHash("sha256").update(text).digest("hex"), length: text.trim().length };
	}
	await workspace.markReady(baseline);
	assert.deepEqual(await workspace.scanPages(), []);
	await workspace.edit("library/notes/n-042.md", "content", "updated");
	assert.deepEqual((await workspace.scanPages()).map((page) => page.path), ["notes/n-042.md"]);
	assert.deepEqual((await workspace.list(".", "n-042")).map((entry) => entry.path), ["notes/n-042.md"]);
});

test("整页覆写防缩水护栏：拦截意外截断，放行 edit 与显式 allowShrink", async () => {
	const workspace = await createWorkspace();
	const longText = `# 长笔记\n${"这是一段完整的正文内容。".repeat(60)}\n`;
	await workspace.write("library/long.md", longText);
	await assert.rejects(
		workspace.write("library/long.md", "# 长笔记\n...其余略...\n"),
		(error: unknown) => error instanceof TaskWorkspaceError && error.code === "shrink_blocked",
	);
	await workspace.edit("library/long.md", "这是一段完整的正文内容。".repeat(50), "已精简。");
	await workspace.write("library/long.md", "# 短版\n", { allowShrink: true });
	assert.equal((await workspace.read("library/long.md")).content, "# 短版\n");
});

test("TaskWorkspace.discard 可丢弃新建草稿，但拒绝删除正式库基线页", async () => {
	const root = await mkdtemp(path.join(tmpdir(), "pt-task-discard-"));
	const workspace = new TaskWorkspace(root);
	await workspace.hostWrite("library/base.md", "# 正式页\n", 0o644);
	await workspace.markReady({ "base.md": { hash: createHash("sha256").update("# 正式页\n").digest("hex"), length: 5 } });
	await workspace.write("library/wrong/draft.md", "# 误写路径\n");
	assert.deepEqual((await workspace.scanPages()).map((p) => p.path), ["wrong/draft.md"]);
	await workspace.discard("library/wrong/draft.md");
	assert.deepEqual(await workspace.scanPages(), []);
	await assert.rejects(
		workspace.discard("library/base.md"),
		(error: unknown) => error instanceof TaskWorkspaceError && error.code === "read_only",
	);
});
