export interface MessageFileRef {
	name: string;
	path: string;
	isHtml: boolean;
}

const KNOWN_FILE_EXT_RE = /\.(?:html?|m?js|cjs|tsx?|jsx|py|jsonl?|mdx?|txt|csv|tsv|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|svg|zip|tar|gz|toml|ya?ml|xml|sql|sh|zsh|bash|fish|rs|go|java|kt|swift|c|cc|cpp|h|hpp|css|scss|less|vue|svelte|log)$/i;
const APP_ROUTE_PREFIXES = ["/agents", "/calendar", "/chats", "/contacts", "/extensions", "/knowledge", "/read-later", "/settings"];

export function isHtmlFilePath(targetPath: string): boolean {
	return /\.html?$/i.test(targetPath.trim().split(/[?#]/, 1)[0] ?? "");
}

function isAppRoute(value: string): boolean {
	const pathOnly = value.split(/[?#]/, 1)[0] ?? value;
	return APP_ROUTE_PREFIXES.some((prefix) => pathOnly === prefix || pathOnly.startsWith(`${prefix}/`));
}

function normalizeCandidate(raw: string): string | undefined {
	let value = raw.trim();
	if (!value || value.includes("\n")) return undefined;
	if (/^(?:https?|mailto|tel|data|blob):/i.test(value) || value.startsWith("/api/") || value.startsWith("#") || value.startsWith("?") || value.startsWith("//")) {
		return undefined;
	}
	if (/^file:/i.test(value)) {
		value = value.replace(/^file:\/\//i, "");
	} else if (/^(?:sandbox|attachment):/i.test(value)) {
		value = value.replace(/^(?:sandbox|attachment):(?:\/\/)?/i, "");
	} else if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
		return undefined;
	}
	const pathOnly = value.split(/[?#]/, 1)[0] ?? value;
	if (!pathOnly || isAppRoute(pathOnly)) return undefined;
	try {
		return decodeURIComponent(pathOnly);
	} catch {
		return pathOnly;
	}
}

function stripTreeComment(segment: string): string {
	return segment
		.replace(/\s+(?:←|<-|#|\/\/|—|--|（|\().*$/, "")
		.trim();
}

function joinPath(base: string, part: string): string {
	const cleanBase = base.replace(/\/+$/, "");
	const cleanPart = part.replace(/^\/+/, "");
	if (!cleanBase) return cleanPart;
	return `${cleanBase}/${cleanPart}`;
}

function fileBasename(targetPath: string): string {
	const normalized = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
	const idx = normalized.lastIndexOf("/");
	return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

/**
 * 解析代码块里的目录树（如 `/abs/dir/\n├── index.html ← 说明\n└── data.json`
 * 或 `sub-dir/\n├── index.html`），还原每个文件的完整相对/绝对路径。
 */
function extractTreeBlockFiles(blockText: string): string[] {
	const lines = blockText.split(/\r?\n/);
	const results: string[] = [];
	// stack[depth] = directory path at that depth
	let rootDir: string | null = null;
	const dirStack: string[] = [];

	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;

		const treeMatch = /^((?:[│|]\s{0,3}|\s{2,4})*)[├└][─\-]{1,3}\s+(.+)$/.exec(rawLine);
		if (!treeMatch) {
			// Check if this line is a root directory header (e.g. `/Users/.../dir/` or `auto-sales-2026-11/`)
			const cleaned = stripTreeComment(trimmed);
			if (cleaned.endsWith("/") && !/\s/.test(cleaned) && !cleaned.startsWith("http")) {
				rootDir = cleaned.replace(/\/+$/, "");
				dirStack.length = 0;
				dirStack[0] = rootDir;
			} else if (KNOWN_FILE_EXT_RE.test(cleaned) && !/\s/.test(cleaned) && (cleaned.includes("/") || cleaned.includes("\\"))) {
				const normalized = normalizeCandidate(cleaned);
				if (normalized) results.push(normalized);
			}
			continue;
		}

		if (rootDir === null) continue;
		const prefix = treeMatch[1] ?? "";
		const entryRaw = stripTreeComment(treeMatch[2] ?? "");
		if (!entryRaw || /\s/.test(entryRaw)) continue;

		// Estimate nesting depth: each tree indent unit is ~4 chars (`│   ` or `    `)
		const depth = Math.max(0, Math.floor(prefix.length / 4));
		const parentDir = dirStack[depth] ?? rootDir;
		if (entryRaw.endsWith("/")) {
			const dirName = entryRaw.replace(/\/+$/, "");
			dirStack[depth + 1] = joinPath(parentDir, dirName);
			dirStack.length = depth + 2;
		} else if (KNOWN_FILE_EXT_RE.test(entryRaw)) {
			const full = normalizeCandidate(joinPath(parentDir, entryRaw));
			if (full) results.push(full);
		}
	}

	return results;
}

/**
 * 从助手回复正文提取可直接点击/预览的工作区文件路径：
 * - 代码块目录树（`dir/\n├── index.html`）
 * - Markdown 链接中的本地文件路径（`[榜单](auto-sales/index.html)`）
 * - 行内代码中的明确带目录本地文件路径（`` `/abs/path/index.html` `` / `` `dir/index.html` ``）
 */
export function extractMessageFileRefs(content: string): MessageFileRef[] {
	if (!content) return [];
	const candidates: string[] = [];

	// 1) Parse fenced code blocks for directory trees or explicit file paths
	const fencedRe = /```[^\n]*\n([\s\S]*?)```/g;
	let withoutFences = content;
	let match: RegExpExecArray | null;
	while ((match = fencedRe.exec(content)) !== null) {
		candidates.push(...extractTreeBlockFiles(match[1] ?? ""));
	}
	withoutFences = content.replace(fencedRe, "\n");

	// 2) Markdown links pointing to local files
	const linkRe = /!?\[[^\]]*\]\(([^)\s]+)\)/g;
	while ((match = linkRe.exec(withoutFences)) !== null) {
		const normalized = normalizeCandidate(match[1] ?? "");
		if (normalized && KNOWN_FILE_EXT_RE.test(normalized)) {
			candidates.push(normalized);
		}
	}

	// 3) Inline code with explicit directory separator + known file extension
	const inlineCodeRe = /`([^`\n]+)`/g;
	while ((match = inlineCodeRe.exec(withoutFences)) !== null) {
		const raw = (match[1] ?? "").trim();
		if (!raw.includes("/") && !raw.includes("\\")) continue;
		const normalized = normalizeCandidate(raw);
		if (normalized && KNOWN_FILE_EXT_RE.test(normalized)) {
			candidates.push(normalized);
		}
	}

	// Deduplicate while preferring fuller paths (absolute > relative) when filenames collide with identical suffix
	const byPath = new Map<string, MessageFileRef>();
	for (const candidate of candidates) {
		if (byPath.has(candidate)) continue;
		const name = fileBasename(candidate);
		if (!name) continue;
		byPath.set(candidate, {
			name,
			path: candidate,
			isHtml: isHtmlFilePath(candidate),
		});
	}

	// Put HTML files first so preview is immediately prominent
	const refs = [...byPath.values()];
	refs.sort((a, b) => Number(b.isHtml) - Number(a.isHtml));
	return refs;
}

/**
 * 若行内代码只写了裸文件名（如 `index.html`），但同一条消息里出现过带目录的完整路径
 * （如 `/Users/.../auto-sales-2026-11/index.html`），优先解析为带目录路径。
 */
export function resolveMessageLocalPath(requested: string, refs: ReadonlyArray<MessageFileRef>): string {
	const trimmed = requested.trim();
	if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return requested;
	const exact = refs.find((ref) => ref.name === trimmed);
	return exact ? exact.path : requested;
}
