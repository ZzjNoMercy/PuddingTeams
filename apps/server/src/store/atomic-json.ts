import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

export const SAFE_OPERATION_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
export const SHA256_HEX = /^[a-f0-9]{64}$/;

export interface AtomicWriteOptions {
	mode?: number;
	dirMode?: number;
	/** fsync temp file before rename (default: true). */
	fsync?: boolean;
	/** fsync parent directory after rename (default: true). */
	dirSync?: boolean;
	/** Use O_EXCL ("wx") when opening temp file (default: true). */
	exclusive?: boolean;
	/** Invoked when durability becomes uncertain (rename failed ambiguously or dirSync failed after rename). */
	onUncertain?: (afterRename: boolean) => void;
	/** Custom directory fsync hook (defaults to `syncDirectory`; allows test fault injection). */
	syncDir?: (dir: string) => Promise<void>;
	/** Mark uncertain on rename failure as well as post-rename dirSync failure (default: false). */
	uncertainOnRenameError?: boolean;
}

export async function syncDirectory(dir: string): Promise<void> {
	const handle = await open(dir, "r");
	try { await handle.sync(); }
	finally { await handle.close(); }
}

export async function writeAtomicFile(
	file: string,
	content: string | Buffer,
	opts: AtomicWriteOptions = {},
): Promise<void> {
	const {
		mode = 0o600,
		dirMode,
		fsync = true,
		dirSync = true,
		exclusive = true,
		onUncertain,
		syncDir = syncDirectory,
		uncertainOnRenameError = false,
	} = opts;
	const dir = path.dirname(file);
	await mkdir(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
	const temp = `${file}.${randomUUID()}.tmp`;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	let renamed = false;
	let enteringRename = false;
	try {
		handle = await open(temp, exclusive ? "wx" : "w", mode);
		await handle.writeFile(content);
		if (fsync) await handle.sync();
		await handle.close();
		handle = undefined;
		enteringRename = true;
		await rename(temp, file);
		renamed = true;
		if (dirSync) await syncDir(dir);
	} catch (error) {
		if (renamed || (enteringRename && uncertainOnRenameError)) onUncertain?.(renamed);
		await handle?.close().catch(() => undefined);
		await unlink(temp).catch(() => undefined);
		throw error;
	}
}

export async function writeAtomicJson(
	file: string,
	data: unknown,
	opts: AtomicWriteOptions & { pretty?: boolean; newline?: boolean } = {},
): Promise<void> {
	const { pretty = false, newline = true, ...writeOpts } = opts;
	const payload = JSON.stringify(data, null, pretty ? 2 : undefined) + (newline ? "\n" : "");
	await writeAtomicFile(file, payload, writeOpts);
}

export async function readJsonOrDefault<T>(
	file: string,
	fallback: () => T,
	parse: (raw: unknown) => T,
	onInvalidJson?: () => never,
): Promise<T> {
	let raw: string;
	try { raw = await readFile(file, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback();
		throw error;
	}
	if (!raw) return fallback();
	let parsed: unknown;
	try { parsed = JSON.parse(raw); }
	catch (error) {
		if (onInvalidJson) onInvalidJson();
		throw error;
	}
	return parse(parsed);
}

export class SerialQueue {
	private tail: Promise<unknown> = Promise.resolve();

	run<T>(action: () => Promise<T>): Promise<T> {
		const next = this.tail.then(action, action);
		this.tail = next.then(() => undefined, () => undefined);
		return next;
	}
}

export class KeyedSerialQueue {
	private readonly queues = new Map<string, Promise<unknown>>();

	async run<T>(key: string, action: () => Promise<T>): Promise<T> {
		const previous = this.queues.get(key) ?? Promise.resolve();
		const next = previous.then(action, action);
		const tail = next.then(() => undefined, () => undefined);
		this.queues.set(key, tail);
		try { return await next; }
		finally { if (this.queues.get(key) === tail) this.queues.delete(key); }
	}
}
