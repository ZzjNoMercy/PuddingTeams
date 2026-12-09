import { createHash } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import { config } from "../config.js";

/**
 * Validate WebSocket upgrade Origin against same-origin Host and configured allowlist.
 * Returns false after closing the socket with 1008 when the origin is rejected.
 */
export function assertWsOrigin(socket: WebSocket, req: FastifyRequest): boolean {
	const origin = req.headers.origin;
	if (!origin) return true;
	let sameOrigin = false;
	try { sameOrigin = new URL(origin).host === req.headers.host; } catch { sameOrigin = false; }
	if (!sameOrigin && !config.allowedOrigins.includes(origin)) {
		socket.close(1008, "origin not allowed");
		return false;
	}
	return true;
}

/** Per-key FIFO async serialization lock (memory-only). */
export class KeyedLock {
	private readonly queues = new Map<string, Promise<unknown>>();

	async run<T>(key: string, action: () => Promise<T>): Promise<T> {
		const previous = this.queues.get(key) ?? Promise.resolve();
		const current = previous.then(action, action);
		const settled = current.then(() => undefined, () => undefined);
		this.queues.set(key, settled);
		try {
			return await current;
		} finally {
			if (this.queues.get(key) === settled) this.queues.delete(key);
		}
	}
}

/** Deterministic knowledge source ID for promoted items (memo / read-later). */
export function promotedSourceId(prefix: string, ownerId: string, operationId: string, itemId: string): string {
	return `${prefix}:${createHash("sha256").update(`${ownerId}:${operationId}:${itemId}`).digest("hex")}`;
}
