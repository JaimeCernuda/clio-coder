/**
 * Composition root of the native GACT v0.2 server. Builds the
 * `GactServerContext`, instantiates the SSE event bus, mounts every module's
 * route table in the right order, starts `http.createServer().listen(port)`,
 * and owns graceful shutdown. This is the ONLY file that imports the module
 * mount functions and assembles them; Phase B module workers never edit it.
 *
 * Backend identity over the wire is `name: "clio-coder"` (see capabilities.ts).
 * Boundary: this file lives under src/engine/** and consumes domain contracts
 * by type only; it never value-imports the pi SDK.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mountAgentRoutes, mountCommandRoutes } from "./agents.js";
import { mountCapabilityRoutes } from "./capabilities.js";
import { internalError, invalidRequest, stub501 } from "./errors.js";
import { createEventBus } from "./events.js";
import {
	BadRequestError,
	createRouter,
	type GactRouter,
	type MatchedRoute,
	methodOf,
	parseQuery,
	pathnameOf,
	readJsonBody,
	writeJsonResponse,
} from "./http.js";
import { mountProviderRoutes } from "./providers.js";
import { mountPermissionRoutes, mountSessionRoutes } from "./sessions.js";
import type { GactServerContext, HttpMethod, RouteRequest, ServeClioGactServerOptions } from "./types.js";

const DEFAULT_HOST = "127.0.0.1";

function buildContext(options: ServeClioGactServerOptions): GactServerContext {
	return {
		chat: options.chat,
		session: options.session ?? null,
		toolRegistry: options.toolRegistry,
		providers: options.providers ?? null,
		agents: options.agents ?? null,
		events: createEventBus(),
		cwd: options.cwd,
		version: options.version,
		permissionTimeoutMs: options.permissionTimeoutMs,
		startedAtMs: Date.now(),
		activeTurnSessionId: null,
	};
}

/**
 * Assemble the route tables. Order is documented but NOT load-bearing: the
 * router applies literal-before-param matching globally, so provider literal
 * routes (`/v1/providers/lm`) beat `/v1/providers/:id` regardless of which
 * table they live in. Capabilities first by convention (discovery surface).
 */
function buildRouter(ctx: GactServerContext): GactRouter {
	return createRouter([
		mountCapabilityRoutes(ctx),
		mountProviderRoutes(ctx),
		mountAgentRoutes(ctx),
		mountCommandRoutes(ctx),
		mountPermissionRoutes(ctx),
		mountSessionRoutes(ctx),
	]);
}

function makeRouteRequest(req: IncomingMessage, res: ServerResponse, matched: MatchedRoute, url: string): RouteRequest {
	let bodyPromise: Promise<unknown> | null = null;
	return {
		method: methodOf(req),
		params: matched.params,
		query: parseQuery(url),
		headers: req.headers,
		raw: req,
		res,
		json<T = unknown>(): Promise<T> {
			if (bodyPromise === null) bodyPromise = readJsonBody<unknown>(req);
			return bodyPromise as Promise<T>;
		},
	};
}

async function dispatch(
	ctx: GactServerContext,
	router: GactRouter,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	const url = req.url ?? "/";
	const method = methodOf(req);
	const pathname = pathnameOf(url);

	// CORS preflight + permissive headers so a local desktop/web client can
	// reach the trust-socket-style server over loopback.
	if (method === ("OPTIONS" as HttpMethod)) {
		res.writeHead(204, corsHeaders());
		res.end();
		return;
	}

	const matched = router.match(method, pathname);
	if (matched === null) {
		stub501(res, `${method} ${pathname}`);
		return;
	}

	const routeReq = makeRouteRequest(req, res, matched, url);
	try {
		const response = await matched.def.handler(routeReq, ctx);
		// SSE handlers write the response themselves and return null.
		if (response === null) return;
		writeJsonResponse(res, { ...response, headers: { ...corsHeaders(), ...response.headers } });
	} catch (err) {
		if (res.headersSent) {
			// An SSE/streaming handler already committed; just drop the socket.
			res.end();
			return;
		}
		if (err instanceof BadRequestError) {
			writeJsonResponse(res, { ...invalidRequest(err.message), headers: corsHeaders() });
			return;
		}
		const message = err instanceof Error ? err.message : String(err);
		writeJsonResponse(res, { ...internalError(message), headers: corsHeaders() });
	}
}

function corsHeaders(): Record<string, string> {
	return {
		"access-control-allow-origin": "*",
		"access-control-allow-methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
		"access-control-allow-headers": "content-type, last-event-id",
	};
}

/**
 * Start the native GACT server and resolve with the process exit code when it
 * stops. Installs SIGINT/SIGTERM handlers for graceful shutdown.
 */
export async function serveClioGactServer(options: ServeClioGactServerOptions): Promise<number> {
	const ctx = buildContext(options);
	const router = buildRouter(ctx);
	const host = options.host ?? DEFAULT_HOST;

	const server: Server = createServer((req, res) => {
		void dispatch(ctx, router, req, res).catch((err) => {
			if (!res.headersSent) {
				const message = err instanceof Error ? err.message : String(err);
				writeJsonResponse(res, internalError(message));
			} else {
				res.end();
			}
		});
	});
	// SSE responses must not be force-timed-out by Node's default socket reaper.
	server.requestTimeout = 0;
	server.headersTimeout = 0;

	await new Promise<void>((resolve, reject) => {
		const onError = (err: Error): void => {
			server.off("listening", onListening);
			reject(err);
		};
		const onListening = (): void => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(options.port, host);
	});

	process.stdout.write(`clio gact: GACT v0.2 server listening on http://${host}:${options.port}\n`);

	return await new Promise<number>((resolve) => {
		let settled = false;
		const shutdown = (code: number): void => {
			if (settled) return;
			settled = true;
			ctx.events.close();
			try {
				ctx.chat.cancel();
			} catch {
				// best-effort: a non-streaming chat throws nothing useful here.
			}
			server.close(() => resolve(code));
			// Force-resolve if lingering keep-alive sockets stall server.close.
			const force = setTimeout(() => resolve(code), 2_000);
			force.unref?.();
		};
		process.once("SIGINT", () => shutdown(0));
		process.once("SIGTERM", () => shutdown(0));
		server.once("close", () => {
			if (!settled) {
				settled = true;
				resolve(0);
			}
		});
	});
}
