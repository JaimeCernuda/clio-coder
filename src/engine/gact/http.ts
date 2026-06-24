/**
 * node:http plumbing: request body read + JSON parse, JSON response writer,
 * and the path/method router. Matching follows a literal-before-param rule so
 * `/v1/providers/lm` and `/v1/providers/:id/models` win over
 * `/v1/providers/:id` regardless of registration order — reproducing the
 * FastAPI literal-before-param win manually.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpMethod, JsonResponse, RouteDef, RouteParams, RouteTable } from "./types.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Thrown by readJsonBody on malformed input; the server maps it to a 400. */
export class BadRequestError extends Error {}

interface CompiledRoute {
	readonly def: RouteDef;
	readonly segments: ReadonlyArray<{ readonly literal: string | null; readonly name: string | null }>;
}

export interface MatchedRoute {
	readonly def: RouteDef;
	readonly params: RouteParams;
}

export interface GactRouter {
	/** Resolve a method+path to a route + extracted params, or null. */
	match(method: string, pathname: string): MatchedRoute | null;
	/** True when a path matches some route under a different method (-> 405). */
	hasPath(pathname: string): boolean;
}

function splitPath(pathname: string): string[] {
	return pathname.split("/").filter((seg) => seg.length > 0);
}

function compile(def: RouteDef): CompiledRoute {
	const segments = splitPath(def.path).map((seg) =>
		seg.startsWith(":") ? { literal: null, name: seg.slice(1) } : { literal: seg, name: null },
	);
	return { def, segments };
}

/**
 * Specificity score for ordering candidates: a literal segment outranks a
 * param at the same position. We sort by a per-position literal-mask so that,
 * among routes of equal length, the most-literal pattern is tried first.
 */
function specificity(route: CompiledRoute): number {
	let score = 0;
	for (const seg of route.segments) {
		score = score * 2 + (seg.literal !== null ? 1 : 0);
	}
	return score;
}

function tryMatch(route: CompiledRoute, parts: ReadonlyArray<string>): RouteParams | null {
	if (route.segments.length !== parts.length) return null;
	const params: Record<string, string> = {};
	for (let i = 0; i < route.segments.length; i++) {
		const seg = route.segments[i];
		const part = parts[i] as string;
		if (seg?.literal !== null && seg?.literal !== undefined) {
			if (seg.literal !== part) return null;
		} else if (seg?.name) {
			params[seg.name] = decodeURIComponent(part);
		}
	}
	return params;
}

export function createRouter(tables: ReadonlyArray<RouteTable>): GactRouter {
	const compiled: CompiledRoute[] = [];
	for (const table of tables) {
		for (const def of table) compiled.push(compile(def));
	}
	// Literal-before-param: higher specificity tried first within a length.
	compiled.sort((a, b) => b.segments.length - a.segments.length || specificity(b) - specificity(a));

	return {
		match(method: string, pathname: string): MatchedRoute | null {
			const parts = splitPath(pathname);
			for (const route of compiled) {
				if (route.def.method !== method) continue;
				const params = tryMatch(route, parts);
				if (params !== null) return { def: route.def, params };
			}
			return null;
		},
		hasPath(pathname: string): boolean {
			const parts = splitPath(pathname);
			return compiled.some((route) => tryMatch(route, parts) !== null);
		},
	};
}

export function parseQuery(url: string): URLSearchParams {
	const idx = url.indexOf("?");
	return new URLSearchParams(idx === -1 ? "" : url.slice(idx + 1));
}

export function pathnameOf(url: string): string {
	const idx = url.indexOf("?");
	return idx === -1 ? url : url.slice(0, idx);
}

export function methodOf(req: IncomingMessage): HttpMethod {
	return (req.method ?? "GET").toUpperCase() as HttpMethod;
}

/** Reads the request body fully and JSON-parses it. Empty body -> {} of T. */
export async function readJsonBody<T = unknown>(req: IncomingMessage): Promise<T> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of req) {
		const buf = chunk as Buffer;
		total += buf.length;
		if (total > MAX_BODY_BYTES) throw new BadRequestError("request body too large");
		chunks.push(buf);
	}
	if (total === 0) return {} as T;
	const text = Buffer.concat(chunks).toString("utf8").trim();
	if (text.length === 0) return {} as T;
	try {
		return JSON.parse(text) as T;
	} catch {
		throw new BadRequestError("request body is not valid JSON");
	}
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
	const text = JSON.stringify(body ?? null);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(text),
		...headers,
	});
	res.end(text);
}

export function writeJsonResponse(res: ServerResponse, response: JsonResponse): void {
	sendJson(res, response.status, response.body, response.headers as Record<string, string> | undefined);
}
