import type { FastifyReply } from "fastify";

export class DomainError<Code extends string = string> extends Error {
	constructor(readonly code: Code, message: string, readonly details?: unknown) {
		super(message);
		this.name = new.target.name;
	}
}

export function domainErrorCode(error: unknown): string | undefined {
	const candidate = error instanceof Error ? (error as { code?: unknown }).code : undefined;
	return typeof candidate === "string" ? candidate : undefined;
}

export function standardDomainStatus(code: string): number {
	if (code === "not_found") return 404;
	if (code === "invalid_input" || code === "invalid_path" || code === "schema_invalid") return 400;
	if (code === "too_large") return 413;
	if (code === "capability_unavailable" || code === "unavailable" || code === "capture_failed") return 422;
	if (code === "not_configured" || code === "authorization_required") return 401;
	if (code === "permission_required") return 403;
	return 409;
}

export interface SendDomainErrorOptions {
	statusForCode?: (code: string) => number;
	fallbackStatus: number;
	fallbackMessage?: string;
	fallbackCode?: string;
	includeDetails?: boolean;
	knownCodes?: readonly string[];
}

export function sendDomainError(reply: FastifyReply, error: unknown, options: SendDomainErrorOptions) {
	const code = domainErrorCode(error);
	if (error instanceof Error && code && (!options.knownCodes || options.knownCodes.includes(code))) {
		const details = options.includeDetails ? (error as { details?: unknown }).details : undefined;
		const status = (options.statusForCode ?? standardDomainStatus)(code);
		return reply.code(status).send({
			error: error.message,
			code,
			...(details !== undefined ? { details } : {}),
		});
	}
	return reply.code(options.fallbackStatus).send({
		error: options.fallbackMessage ?? (error instanceof Error ? error.message : String(error)),
		...(options.fallbackCode ? { code: options.fallbackCode } : {}),
	});
}
