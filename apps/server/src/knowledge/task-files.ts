import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DomainError } from "../platform/domain-error.js";

/** 单次提交容量上限：仅计新增或变更的候选页面（未改动的基线副本不计入）。 */
export const TASK_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const TASK_MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const TASK_MAX_PAGES = 100;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_GREP_MATCHES = 40;
/** 整页覆写防缩水阈值：原正文 >= 500 字且新正文 < 40% 时拦截，提示改用 edit。 */
const SHRINK_MIN_CHARS = 500;
const SHRINK_MIN_RATIO = 0.4;

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export class TaskWorkspaceError extends DomainError<"invalid_path" | "not_found" | "read_only" | "too_large" | "sealed" | "invalid_input" | "shrink_blocked"> {}

export interface TaskPage {
	/** 相对 library 根（即正式库 contentRoot）的路径，例如 wiki/concepts/x.md。 */
	path: string;
	content: string;
	size: number;
}

export type TaskBaselineMap = Record<string, { hash: string; length: number }>;

/**
 * 一次整理任务的候选工作区（file as API 的唯一工作副本）。
 *
 * 目录布局：
 *   AGENTS.md / wiki.schema.json / task.md   只读规则
 *   sources/                                 只读素材（含 manifest.json）
 *   library/                                 可写候选，镜像正式库 contentRoot 坐标
 *   .host/                                   宿主私有：ready / sealed / baseline.json / reads.jsonl
 */
export class TaskWorkspace {
	constructor(readonly root: string, private readonly options: { sourcesRoot?: string } = {}) {}

	get library(): string { return path.join(this.root, "library"); }
	get sources(): string { return this.options.sourcesRoot ?? path.join(this.root, "sources"); }
	get hostDir(): string { return path.join(this.root, ".host"); }
	private get readyMarker(): string { return path.join(this.hostDir, "ready"); }
	private get sealedMarker(): string { return path.join(this.hostDir, "sealed"); }
	private get baselineFile(): string { return path.join(this.hostDir, "baseline.json"); }
	private get evidenceFile(): string { return path.join(this.hostDir, "reads.jsonl"); }

	async ready(): Promise<boolean> { return Boolean(await lstat(this.readyMarker).catch(() => null)); }
	async markReady(baseline: TaskBaselineMap = {}): Promise<void> {
		await mkdir(this.hostDir, { recursive: true, mode: 0o700 });
		await writeFile(this.baselineFile, JSON.stringify(baseline), { mode: 0o600 });
		await writeFile(this.readyMarker, new Date().toISOString(), { mode: 0o600 });
	}
	async isSealed(): Promise<boolean> { return Boolean(await lstat(this.sealedMarker).catch(() => null)); }
	async seal(): Promise<void> { await mkdir(this.hostDir, { recursive: true, mode: 0o700 }); await writeFile(this.sealedMarker, new Date().toISOString(), { mode: 0o600 }); }

	private async readBaseline(): Promise<TaskBaselineMap> {
		const raw = await readFile(this.baselineFile, "utf8").catch(() => "");
		if (!raw) return {};
		try { return JSON.parse(raw) as TaskBaselineMap; } catch { return {}; }
	}

	/** 宿主写入（不受候选工具限制）：规则、素材、库副本。 */
	async hostWrite(relative: string, bytes: Buffer | string, mode = 0o444): Promise<void> {
		const target = this.hostResolve(relative);
		await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(target, bytes, { mode });
	}

	private hostResolve(relative: string): string {
		if (!relative || path.isAbsolute(relative) || relative.includes("\0")) throw new TaskWorkspaceError("invalid_path", "任务路径无效");
		const target = path.resolve(this.root, relative);
		if (target !== this.root && !target.startsWith(`${this.root}${path.sep}`)) throw new TaskWorkspaceError("invalid_path", "任务路径越界");
		const parts = path.relative(this.root, target).split(path.sep);
		if (parts.some((part) => part === ".." || part.startsWith("."))) throw new TaskWorkspaceError("invalid_path", "任务路径无效");
		return target;
	}

	/** 模型可见路径：相对任务根；写只能落在 library/**，读不能进入 .host/**。 */
	private async resolve(relative: string, access: "read" | "write"): Promise<string> {
		if (!relative || path.isAbsolute(relative) || relative.includes("\0")) throw new TaskWorkspaceError("invalid_path", "路径必须是任务目录内的相对路径");
		const isSources = relative === "sources" || relative.startsWith("sources/");
		const base = isSources ? this.sources : this.root;
		const rest = isSources ? relative.slice("sources".length).replace(/^\//, "") : relative;
		const target = rest ? path.resolve(base, rest) : base;
		if (target !== base && !target.startsWith(`${base}${path.sep}`)) throw new TaskWorkspaceError("invalid_path", "路径越出任务目录");
		const relativeParts = path.relative(base, target).split(path.sep).filter(Boolean);
		if (relativeParts.some((part) => part === ".." || part === ".host")) throw new TaskWorkspaceError("invalid_path", "路径无效或属于宿主私有区");
		if (access === "write") {
			if (isSources) throw new TaskWorkspaceError("read_only", "sources/ 是只读素材");
			if (await this.isSealed()) throw new TaskWorkspaceError("sealed", "候选已提交；继续修改请开始新的整理任务");
			if (!target.startsWith(`${this.library}${path.sep}`)) throw new TaskWorkspaceError("read_only", "只能写 library/ 下的候选文件");
			if (!target.endsWith(".md")) throw new TaskWorkspaceError("invalid_input", "候选只接受 Markdown 文件");
			if (relativeParts.some((part) => part.startsWith("."))) throw new TaskWorkspaceError("invalid_path", "路径无效");
		}
		let current = base;
		for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
			current = path.join(current, part);
			const info = await lstat(current).catch(() => null);
			if (!info) break;
			if (info.isSymbolicLink()) throw new TaskWorkspaceError("invalid_path", "路径包含符号链接");
		}
		return target;
	}

	private async recordRead(relative: string, content: string): Promise<void> {
		await mkdir(this.hostDir, { recursive: true, mode: 0o700 });
		await appendFile(this.evidenceFile, `${JSON.stringify({ at: new Date().toISOString(), path: relative, hash: sha(content) })}\n`, { mode: 0o600 });
	}

	async read(relative: string): Promise<{ path: string; content: string; size: number; hash: string }> {
		const target = await this.resolve(relative, "read");
		const info = await lstat(target).catch(() => null);
		if (!info?.isFile()) throw new TaskWorkspaceError("not_found", "文件不存在");
		if (info.size > MAX_READ_BYTES) throw new TaskWorkspaceError("too_large", "文件超过 2 MiB，无法读取");
		const content = await readFile(target, "utf8");
		await this.recordRead(relative, content);
		return { path: relative, content, size: info.size, hash: sha(content) };
	}

	/** 列出目录；提供 pattern 时递归按路径子串查找（默认在 library/ 下查找）。 */
	async list(relative = ".", pattern?: string): Promise<Array<{ name: string; path?: string; type: "file" | "directory"; size?: number }>> {
		if (pattern !== undefined) {
			if (!pattern || pattern.includes("\0")) throw new TaskWorkspaceError("invalid_input", "pattern 无效");
			const scope = relative === "." ? "library" : relative;
			const target = await this.resolve(scope, "read");
			const prefix = path.relative(this.library, target);
			const files = await this.walk(target, prefix.startsWith("..") ? "" : prefix);
			const needle = pattern.toLowerCase();
			return files.filter((file) => file.path.toLowerCase().includes(needle)).slice(0, TASK_MAX_PAGES)
				.map(({ path: filePath, size }) => ({ name: path.basename(filePath), path: filePath, type: "file" as const, size }));
		}
		const target = await this.resolve(relative, "read");
		const entries = await readdir(target, { withFileTypes: true }).catch(() => null);
		if (!entries) throw new TaskWorkspaceError("not_found", "目录不存在");
		return entries.filter((entry) => !entry.name.startsWith(".")).sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
			.slice(0, MAX_LIST_ENTRIES)
			.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" as const : "file" as const }));
	}

	async write(relative: string, content: string, options?: { allowShrink?: boolean }): Promise<{ path: string; size: number; hash: string }> {
		const target = await this.resolve(relative, "write");
		const bytes = Buffer.from(content, "utf8");
		if (bytes.length > TASK_MAX_FILE_BYTES) throw new TaskWorkspaceError("too_large", "候选文件超过 2 MiB");
		if (!options?.allowShrink) {
			const existing = await readFile(target, "utf8").catch(() => null);
			const oldLength = existing?.trim().length ?? 0;
			const newLength = content.trim().length;
			if (oldLength >= SHRINK_MIN_CHARS && newLength < oldLength * SHRINK_MIN_RATIO) {
				throw new TaskWorkspaceError("shrink_blocked", `整页覆写导致正文大幅缩水（原 ${oldLength} 字 → 新 ${newLength} 字）；为防止意外截断，请改用 knowledge_task_edit 局部修改，若确需大幅精简请传 allowShrink=true`);
			}
		}
		await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
		await writeFile(target, bytes, { mode: 0o644 });
		return { path: relative, size: bytes.length, hash: sha(bytes) };
	}

	/** 丢弃本次任务在 library/ 下新建的草稿；正式库基线页面不可删除。 */
	async discard(relative: string): Promise<{ path: string; discarded: true }> {
		const target = await this.resolve(relative, "write");
		const relLib = path.relative(this.library, target).split(path.sep).join("/");
		const baseline = await this.readBaseline();
		if (relLib in baseline) throw new TaskWorkspaceError("read_only", "首版不支持删除正式库既有页面");
		await unlink(target).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return;
			throw error;
		});
		return { path: relative, discarded: true };
	}

	async edit(relative: string, find: string, replace: string): Promise<{ path: string; size: number; hash: string }> {
		if (!find) throw new TaskWorkspaceError("invalid_input", "old_text 不能为空");
		const current = await this.read(relative);
		const first = current.content.indexOf(find);
		if (first < 0) throw new TaskWorkspaceError("invalid_input", "old_text 未在文件中找到");
		if (current.content.indexOf(find, first + find.length) >= 0) throw new TaskWorkspaceError("invalid_input", "old_text 在文件中出现多次，请提供更长的唯一片段");
		return this.write(relative, `${current.content.slice(0, first)}${replace}${current.content.slice(first + find.length)}`, { allowShrink: true });
	}

	async grep(query: string, relative = "library"): Promise<Array<{ path: string; line: number; text: string }>> {
		if (!query || query.includes("\0")) throw new TaskWorkspaceError("invalid_input", "query 无效");
		const target = await this.resolve(relative, "read");
		const info = await lstat(target).catch(() => null);
		const files = info?.isDirectory() ? await this.walk(target, path.relative(this.library, target)) : [{ path: path.relative(this.library, target), absolute: target, size: 0 }];
		const matches: Array<{ path: string; line: number; text: string }> = [];
		for (const file of files) {
			if (!file.path.endsWith(".md") || matches.length >= MAX_GREP_MATCHES) continue;
			const content = await readFile(file.absolute, "utf8").catch(() => "");
			for (const [index, line] of content.split("\n").entries()) {
				if (!line.includes(query)) continue;
				matches.push({ path: file.path, line: index + 1, text: line.slice(0, 240) });
				if (matches.length >= MAX_GREP_MATCHES) break;
			}
		}
		return matches;
	}

	/** 提交时扫描 library：跳过与基线完全一致的未改动文件，只收集新增或修改的 Markdown。 */
	async scanPages(): Promise<TaskPage[]> {
		const target = await this.resolve("library", "read");
		const baseline = await this.readBaseline();
		const files = await this.walk(target, "");
		const pages: TaskPage[] = [];
		let total = 0;
		for (const file of files) {
			if (!file.path.endsWith(".md")) continue;
			const bytes = await readFile(file.absolute);
			if (baseline[file.path]?.hash === sha(bytes)) continue;
			if (bytes.length > TASK_MAX_FILE_BYTES) throw new TaskWorkspaceError("too_large", `候选文件超过 2 MiB：${file.path}`);
			total += bytes.length;
			if (total > TASK_MAX_TOTAL_BYTES) throw new TaskWorkspaceError("too_large", "候选总量超过 8 MiB");
			pages.push({ path: file.path, content: bytes.toString("utf8"), size: bytes.length });
			if (pages.length > TASK_MAX_PAGES) throw new TaskWorkspaceError("too_large", `候选页数超过 ${TASK_MAX_PAGES}`);
		}
		return pages.sort((a, b) => a.path.localeCompare(b.path));
	}

	async evidence(): Promise<Array<{ at: string; path: string; hash: string }>> {
		const raw = await readFile(this.evidenceFile, "utf8").catch(() => "");
		return raw.split("\n").filter(Boolean).flatMap((line) => {
			try {
				const value = JSON.parse(line) as { at?: unknown; path?: unknown; hash?: unknown };
				return typeof value.at === "string" && typeof value.path === "string" && typeof value.hash === "string" ? [{ at: value.at, path: value.path, hash: value.hash }] : [];
			} catch { return []; }
		});
	}

	private async walk(dir: string, prefix: string): Promise<Array<{ path: string; absolute: string; size: number }>> {
		const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		const files: Array<{ path: string; absolute: string; size: number }> = [];
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			const absolute = path.join(dir, entry.name);
			if (entry.isSymbolicLink()) throw new TaskWorkspaceError("invalid_path", `候选区包含符号链接：${relative}`);
			if (entry.isDirectory()) { files.push(...await this.walk(absolute, relative)); continue; }
			const info = await lstat(absolute).catch(() => null);
			if (info?.isFile()) files.push({ path: relative, absolute, size: info.size });
		}
		return files;
	}
}

/** 会话内整理与后台整理共享的 5 个受限任务文件工具。 */
export function createTaskFileTools(
	resolveWorkspace: (bindingId?: string) => Promise<TaskWorkspace> | TaskWorkspace,
	guard?: (signal?: AbortSignal) => Promise<void>,
): ToolDefinition[] {
	const wrap = <T extends ReturnType<typeof Type.Object>>(
		name: string, label: string, description: string, parameters: T,
		run: (workspace: TaskWorkspace, args: any) => Promise<unknown>,
	): ToolDefinition => defineTool({
		name, label, description, parameters,
		execute: async (_toolCallId: string, args: any, signal?: AbortSignal) => {
			await guard?.(signal);
			const workspace = await resolveWorkspace(args.bindingId);
			return { content: [{ type: "text" as const, text: JSON.stringify(await run(workspace, args)) }], details: {} };
		},
	});
	return [
		wrap("knowledge_task_ls", "列出或查找任务文件", "列出任务目录；传 pattern 时在 library/（或指定 path）按路径子串递归查找。",
			Type.Object({ bindingId: Type.Optional(Type.String()), path: Type.Optional(Type.String()), pattern: Type.Optional(Type.String({ minLength: 1 })) }),
			(workspace, args) => workspace.list(args.path ?? ".", args.pattern)),
		wrap("knowledge_task_read", "读取任务文件", "读取任务目录中的文件（AGENTS.md、wiki.schema.json、sources/**、library/**）；读取会记录证据。",
			Type.Object({ bindingId: Type.Optional(Type.String()), path: Type.String() }),
			(workspace, args) => workspace.read(args.path)),
		wrap("knowledge_task_write", "写入候选文件", "写入 library/ 下的 Markdown 候选（只能写 .md，提交后封存；大幅缩水已有长页需改用 edit 或传 allowShrink=true；传 discard=true 可丢弃本次新建的错误草稿，不可删正式库既有页）。",
			Type.Object({ bindingId: Type.Optional(Type.String()), path: Type.String(), content: Type.Optional(Type.String({ maxLength: 2_000_000 })), allowShrink: Type.Optional(Type.Boolean()), discard: Type.Optional(Type.Boolean()) }),
			(workspace, args) => args.discard ? workspace.discard(args.path) : workspace.write(args.path, args.content ?? "", { allowShrink: args.allowShrink })),
		wrap("knowledge_task_edit", "编辑候选文件", "在 library/ 的 Markdown 中替换唯一一段文本；old_text 必须恰好出现一次。",
			Type.Object({ bindingId: Type.Optional(Type.String()), path: Type.String(), old_text: Type.String({ minLength: 1 }), new_text: Type.String({ maxLength: 2_000_000 }) }),
			(workspace, args) => workspace.edit(args.path, args.old_text, args.new_text)),
		wrap("knowledge_task_grep", "检索任务文件", "在 library/ 中按字面检索，返回命中行与行号。",
			Type.Object({ bindingId: Type.Optional(Type.String()), query: Type.String({ minLength: 1 }), path: Type.Optional(Type.String()) }),
			(workspace, args) => workspace.grep(args.query, args.path ?? "library")),
	];
}
