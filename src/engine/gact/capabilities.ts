/**
 * §3.3 /v1/capabilities, §3.4 /v1/health, §6.1 workspaces (one workspace =
 * the clio-coder cwd).
 *
 * Phase A ships the capabilities + health + workspace routes so the server
 * boots and answers discovery probes honestly. impl:agents owns extending
 * this module (it shares the file with §6.5/§6.13 wiring); the route shapes
 * here are already correct against the SPEC and need not change.
 */

import { basename } from "node:path";
import { notFound } from "./errors.js";
import type {
	Capabilities,
	CapabilityFlagsWire,
	GactServerContext,
	HealthIntegration,
	HealthResponse,
	IntegrationStatus,
	JsonResponse,
	RouteRequest,
	RouteTable,
	Workspace,
} from "./types.js";

export const WORKSPACE_ID = "ws_default";

const CAPABILITY_FLAGS: CapabilityFlagsWire = {
	workspaces: true,
	sessions: true,
	permissions: true,
	providers: true,
	agents: true,
	commands: true,
	thinking_blocks: true,
	structured_errors: true,
	cost_tracking: true,
	mcp: false,
	lsp: false,
	files: false,
	diffs: false,
	voice: false,
	subagents: false,
	session_branching: false,
	session_sharing: false,
	session_export: false,
	session_summary: false,
	attachments_upload: false,
	multimodal_image_parts: false,
	edit_modes: false,
	plan_mode: false,
	search_messages: false,
	agent_write: false,
	skills_extraction: false,
	agent_routing: false,
	memory: false,
	integration_health: true,
	tool_telemetry: true,
	metrics: false,
	hooks: false,
	session_tasks: false,
	scheduled_sessions: false,
};

function buildCapabilities(ctx: GactServerContext): Capabilities {
	return {
		contract_version: "0.2",
		backend: {
			name: "clio-coder",
			version: ctx.version,
			vendor: "iowarp",
			homepage: "https://github.com/iowarp/clio-coder",
		},
		capabilities: CAPABILITY_FLAGS,
		transports: { events_sse: true, events_websocket: false },
		auth: { schemes: ["trust_socket"], current: "trust_socket" },
		extensions: [],
	};
}

function worstStatus(statuses: ReadonlyArray<IntegrationStatus>): IntegrationStatus {
	if (statuses.includes("unavailable")) return "unavailable";
	if (statuses.includes("degraded")) return "degraded";
	return "ready";
}

function buildHealth(ctx: GactServerContext): HealthResponse {
	const integrations: HealthIntegration[] = [
		{ name: "api", status: "ready", detail: "GACT HTTP surface serving" },
		{
			name: "sessions",
			status: ctx.session ? "ready" : "unavailable",
			detail: ctx.session ? "session store bound" : "no session contract wired",
		},
		{ name: "agent", status: "ready", detail: "clio-coder chat loop ready" },
		{
			name: "providers",
			status: ctx.providers ? "ready" : "unavailable",
			detail: ctx.providers ? "providers domain bound" : "no providers contract wired",
		},
	];
	const uptimeS = Math.max(0, Math.floor((Date.now() - ctx.startedAtMs) / 1000));
	const overall = worstStatus(integrations.map((i) => i.status));
	return {
		healthy: overall !== "unavailable",
		uptime_s: uptimeS,
		overall_status: overall,
		integrations,
	};
}

function buildWorkspace(ctx: GactServerContext): Workspace {
	const now = new Date(ctx.startedAtMs).toISOString();
	return {
		id: WORKSPACE_ID,
		name: basename(ctx.cwd) || "default",
		root_path: ctx.cwd,
		storage_root: ctx.cwd,
		created_at: now,
		updated_at: now,
		config: {},
		metadata: {},
	};
}

export function mountCapabilityRoutes(ctx: GactServerContext): RouteTable {
	return [
		{
			method: "GET",
			path: "/v1/capabilities",
			handler: async (): Promise<JsonResponse> => ({ status: 200, body: buildCapabilities(ctx) }),
		},
		{
			method: "GET",
			path: "/v1/health",
			handler: async (): Promise<JsonResponse> => ({ status: 200, body: buildHealth(ctx) }),
		},
		{
			method: "GET",
			path: "/v1/workspaces",
			handler: async (): Promise<JsonResponse> => ({ status: 200, body: { workspaces: [buildWorkspace(ctx)] } }),
		},
		{
			method: "GET",
			path: "/v1/workspaces/:id",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				if (req.params.id !== WORKSPACE_ID) {
					return notFound(`unknown workspace: ${req.params.id}`, { details: { available: [WORKSPACE_ID] } });
				}
				return { status: 200, body: buildWorkspace(ctx) };
			},
		},
	];
}
