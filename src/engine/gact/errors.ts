/**
 * §6.0 / §14 error envelope construction + the 501 stub for out-of-scope
 * routes. Every 4xx/5xx body is `{ error: ErrorInfo }`; the discriminator
 * key is `error` (the §14 tag), matching the reconciled clio-agent wire.
 */

import type { ServerResponse } from "node:http";
import type { ErrorEnvelope, ErrorInfo, ErrorTag, JsonResponse } from "./types.js";

export interface ErrorEnvelopeOptions {
	readonly details?: Record<string, unknown>;
	readonly recoverable?: boolean;
	readonly retryAfterS?: number;
}

/** Build a §6.0 error envelope. `details` is always an object on the wire. */
export function errorEnvelope(tag: ErrorTag, message: string, opts: ErrorEnvelopeOptions = {}): ErrorEnvelope {
	const info: ErrorInfo = {
		error: tag,
		message,
		details: opts.details ?? {},
		recoverable: opts.recoverable ?? false,
		...(opts.retryAfterS !== undefined ? { retry_after_s: opts.retryAfterS } : {}),
	};
	return { error: info };
}

/** HTTP status that pairs with each taxonomy tag. */
function statusForTag(tag: ErrorTag): number {
	switch (tag) {
		case "not_found":
			return 404;
		case "unsupported":
			return 501;
		case "invalid_request":
			return 400;
		case "permission_error":
			return 403;
		case "dependency_missing":
		case "provider_configuring":
			return 503;
		default:
			return 500;
	}
}

/** A JsonResponse carrying a §6.0 envelope at the tag's canonical status. */
export function errorResponse(tag: ErrorTag, message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return { status: statusForTag(tag), body: errorEnvelope(tag, message, opts) };
}

export function notFound(message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return errorResponse("not_found", message, opts);
}

export function unsupported(message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return errorResponse("unsupported", message, opts);
}

export function invalidRequest(message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return errorResponse("invalid_request", message, opts);
}

export function dependencyMissing(message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return errorResponse("dependency_missing", message, opts);
}

export function internalError(message: string, opts: ErrorEnvelopeOptions = {}): JsonResponse {
	return errorResponse("internal_error", message, opts);
}

/**
 * Writes a §6.0 `unsupported` 501 envelope directly to an unmatched request.
 * The fall-through for every route not advertised in §3.3 capabilities.
 */
export function stub501(res: ServerResponse, path = "this route"): void {
	const envelope = errorEnvelope("unsupported", `${path} is not implemented by clio-coder`, {
		details: { backend: "clio-coder" },
	});
	const body = JSON.stringify(envelope);
	res.writeHead(501, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
	});
	res.end(body);
}
