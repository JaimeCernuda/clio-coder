/**
 * GACT v0.2 wire types + the shared server context every route module codes
 * against. This is the FOUNDATION interface contract: four parallel module
 * implementers (sessions, providers, agents, capabilities/commands) consume
 * the exports here. The wire shapes mirror the GACT v0.2 SPEC (external/
 * gact-tui/contract/SPEC.md) and the clio-agent shape template, but the
 * backend identity reported over the wire is always `name: "clio-coder"`.
 *
 * Boundary note: this file is type-only against the domain contracts it
 * references (SessionContract, ProvidersContract, AgentsContract, ToolRegistry)
 * and never value-imports the pi SDK. The turn driver consumes the chat loop
 * through the structural `GactChat` surface below rather than the concrete
 * ChatLoop, so engine/gact stays decoupled from the interactive layer.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentsContract } from "../../domains/agents/contract.js";
import type { ProvidersContract } from "../../domains/providers/contract.js";
import type { SessionContract } from "../../domains/session/contract.js";
import type { ToolRegistry } from "../../tools/registry.js";
import type { EmittedEvent, GactEvent, GactEventBus } from "./events.js";

export type { EmittedEvent, GactEvent, GactEventBus };

// ---------------------------------------------------------------------------
// §3.3 Capabilities + §3.4 Health
// ---------------------------------------------------------------------------

export type ContractVersion = "0.2";

export type IntegrationStatus = "ready" | "degraded" | "unavailable";

export interface BackendInfo {
	readonly name: "clio-coder";
	readonly version: string;
	readonly vendor: string;
	readonly homepage: string;
}

/**
 * Honest v1 flag map. Every flag we advertise `true` is backed by a real
 * mounted route; everything we cannot yet serve is `false` and its routes
 * fall through to the §6.0 `unsupported` 501 stub. Unknown `x_*` keys are
 * tolerated by generic clients, so we ship none.
 */
export interface CapabilityFlagsWire {
	readonly workspaces: true;
	readonly sessions: true;
	readonly permissions: true;
	readonly providers: true;
	readonly agents: true;
	readonly commands: true;
	readonly thinking_blocks: true;
	readonly structured_errors: true;
	readonly cost_tracking: true;
	readonly mcp: false;
	readonly lsp: false;
	readonly files: false;
	readonly diffs: false;
	readonly voice: false;
	readonly subagents: false;
	readonly session_branching: false;
	readonly session_sharing: false;
	readonly session_export: false;
	readonly session_summary: false;
	readonly attachments_upload: false;
	readonly multimodal_image_parts: false;
	readonly edit_modes: false;
	readonly plan_mode: false;
	readonly search_messages: false;
	readonly agent_write: false;
	readonly skills_extraction: false;
	readonly agent_routing: false;
	readonly memory: false;
	readonly integration_health: true;
	readonly tool_telemetry: true;
	readonly metrics: false;
	readonly hooks: false;
	readonly session_tasks: false;
	readonly scheduled_sessions: false;
}

export interface Capabilities {
	readonly contract_version: ContractVersion;
	readonly backend: BackendInfo;
	readonly capabilities: CapabilityFlagsWire;
	readonly transports: { readonly events_sse: true; readonly events_websocket: false };
	readonly auth: { readonly schemes: readonly ["trust_socket"]; readonly current: "trust_socket" };
	readonly extensions: readonly [];
}

export interface HealthIntegration {
	readonly name: string;
	readonly status: IntegrationStatus;
	readonly detail: string;
}

export interface HealthResponse {
	readonly healthy: boolean;
	readonly uptime_s: number;
	readonly overall_status: IntegrationStatus;
	readonly integrations: ReadonlyArray<HealthIntegration>;
}

// ---------------------------------------------------------------------------
// §6.1 Workspace
// ---------------------------------------------------------------------------

export interface Workspace {
	readonly id: string;
	readonly name: string;
	readonly root_path: string;
	readonly storage_root: string;
	readonly created_at: string;
	readonly updated_at: string;
	readonly config: Record<string, unknown>;
	readonly metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// §4.2 Session
// ---------------------------------------------------------------------------

export type SessionStatus = "idle" | "running" | "waiting_permission" | "waiting_user" | "error" | "cancelled";

export interface ModelRef {
	readonly provider_id: string;
	readonly model_id: string;
	readonly variant: string | null;
}

export interface AgentRef {
	readonly id: string;
	readonly mode: string | null;
}

export interface Session {
	readonly id: string;
	readonly workspace_id: string;
	readonly title: string;
	readonly status: SessionStatus;
	readonly created_at: string;
	readonly updated_at: string;
	readonly message_count: number;
	readonly parent_session_id: string | null;
	readonly model: ModelRef;
	readonly agent: AgentRef;
	readonly tokens_input: number;
	readonly tokens_output: number;
	readonly cost_usd: number;
	readonly mode: string | null;
	readonly edit_mode: string | null;
	readonly routing_mode: string | null;
	readonly metadata: Record<string, unknown>;
	readonly archived: boolean;
}

// ---------------------------------------------------------------------------
// §4.5 Part + §4.4 Message
// ---------------------------------------------------------------------------

export type PartType = "text" | "thinking" | "tool_call" | "tool_result" | "routing_decision" | "file_diff" | "image";

/**
 * Flat part struct (clio-agent `Part` template): the discriminator is `type`
 * and only the fields relevant to that type are populated. `metadata` rides
 * vendor hints such as `{kind:"plan"}` for the clio_plan_update text part.
 */
export interface Part {
	id: string;
	type: PartType;
	metadata: Record<string, unknown>;
	text?: string;
	thinking?: string;
	signature?: string;
	// tool_call
	call_id?: string;
	tool_name?: string;
	input?: unknown;
	// tool_result
	content?: Part[];
	is_error?: boolean;
	cached?: boolean;
	duration_ms?: number;
}

export interface MessageTokens {
	readonly input: number;
	readonly output: number;
	readonly cache_read: number;
	readonly cache_write: number;
}

export type MessageRole = "user" | "assistant" | "system" | "tool";

export interface Message {
	id: string;
	session_id: string;
	role: MessageRole;
	created_at: string;
	updated_at: string;
	parts: Part[];
	tokens: MessageTokens;
	cost_usd: number;
	stop_reason: string | null;
	error_info?: ErrorInfo;
	metadata: Record<string, unknown>;
}

export interface PostMessageResponse {
	readonly message_id: string;
	readonly accepted_at: string;
}

// ---------------------------------------------------------------------------
// §6.0 / §14 Error taxonomy
// ---------------------------------------------------------------------------

export type ErrorTag =
	| "not_found"
	| "unsupported"
	| "dependency_missing"
	| "provider_configuring"
	| "internal_error"
	| "permission_error"
	| "invalid_request";

export interface ErrorInfo {
	readonly error: ErrorTag;
	readonly message: string;
	readonly details: Record<string, unknown>;
	readonly recoverable: boolean;
	readonly retry_after_s?: number;
}

export interface ErrorEnvelope {
	readonly error: ErrorInfo;
}

// ---------------------------------------------------------------------------
// §6.12 Providers & Models
// ---------------------------------------------------------------------------

export interface ProviderWire {
	readonly id: string;
	readonly name: string;
	readonly auth_methods: ReadonlyArray<string>;
	readonly is_authenticated: boolean;
	readonly default_model: string;
	readonly api_base: string;
	readonly env_keys: ReadonlyArray<string>;
	readonly description: string;
	readonly metadata: Record<string, unknown>;
}

/** Per-model capability flags surfaced to the picker (§6.12 Model.supports). */
export interface ModelCapabilitiesWire {
	readonly chat: boolean;
	readonly tools: boolean;
	readonly reasoning: boolean;
	readonly vision: boolean;
	readonly audio: boolean;
	readonly embeddings: boolean;
	readonly rerank: boolean;
	readonly fim: boolean;
	readonly toolCallFormat?: string;
	readonly thinkingFormat?: string;
	readonly structuredOutputs?: boolean;
}

export interface ModelWire {
	readonly id: string;
	readonly context_window: number;
	readonly max_tokens: number;
	readonly capabilities: ModelCapabilitiesWire;
	readonly load_state: string;
	readonly source: string;
}

export type ModelSource = "live" | "static_catalog" | "unavailable";

export interface ProviderModelsResponse {
	readonly models: ReadonlyArray<ModelWire>;
	readonly source: ModelSource;
	readonly error?: string;
}

/** One eligible orchestrator target offered in the LM picker (§6.12). */
export interface LMProviderPreset {
	readonly provider_id: string;
	readonly name: string;
	readonly model: string;
	readonly api_base: string;
	readonly supports_vision: boolean;
}

export interface LMProviderInfo {
	readonly configured: boolean;
	readonly provider: string;
	readonly model: string;
	readonly api_base: string;
	readonly thinking_budget: string;
	readonly state: "ready" | "configuring" | "error" | "unconfigured";
	readonly status_message: string;
	readonly error: string;
	readonly presets: ReadonlyArray<LMProviderPreset>;
}

export interface LMProviderRequest {
	readonly provider: string;
	readonly model?: string;
}

// ---------------------------------------------------------------------------
// §6.5 Agents + §6.13 Commands
// ---------------------------------------------------------------------------

export interface AgentCapabilityRef {
	readonly kind: "tool" | "skill" | "command";
	readonly id: string;
	readonly title: string;
	readonly source: string;
	readonly status: string;
	readonly metadata: Record<string, unknown>;
}

export interface AgentDef {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly source: string;
	readonly tools: ReadonlyArray<string>;
	readonly skills: ReadonlyArray<string>;
	readonly tier: number;
	readonly specialization: string;
	readonly keywords: ReadonlyArray<string>;
	readonly capability_refs: ReadonlyArray<AgentCapabilityRef>;
	readonly enabled: boolean;
	readonly validation_errors: ReadonlyArray<string>;
	readonly metadata: Record<string, unknown>;
}

export interface CommandRow {
	readonly id: string;
	readonly title: string;
	readonly description: string;
	readonly source: string;
	readonly status: string;
	readonly enabled: boolean;
	readonly error: string;
	readonly metadata: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Chat-loop adapter surface (structural subset of ChatLoop)
// ---------------------------------------------------------------------------

/**
 * The chat-loop surface the turn driver consumes. A structural subset of the
 * interactive ChatLoop so engine/gact never imports the concrete class. The
 * orchestrator passes the already-built ChatLoop instance, which satisfies
 * this shape (`steer` is optional because not every adapter exposes it).
 */
export interface GactChat {
	submit(text: string, options?: unknown): Promise<void>;
	cancel(): void;
	onEvent(handler: (event: unknown) => void): () => void;
	isStreaming(): boolean;
	getSessionId(): string | null;
	steer?(text: string): boolean;
	dispose?(): void;
}

// ---------------------------------------------------------------------------
// Shared server context — built once in server.ts, given to every handler
// ---------------------------------------------------------------------------

/**
 * Everything every route handler is given. Built once in server.ts. Domain
 * contracts are nullable so the matching capability flag and routes degrade
 * honestly (503 / cap=false) when a domain could not be loaded at boot.
 */
export interface GactServerContext {
	readonly chat: GactChat;
	/** null -> sessions/messages routes report unavailable. */
	readonly session: SessionContract | null;
	readonly toolRegistry: ToolRegistry;
	/** null -> providers cap=false, routes unavailable. */
	readonly providers: ProvidersContract | null;
	/** null -> agents cap=false, routes unavailable. */
	readonly agents: AgentsContract | null;
	readonly events: GactEventBus;
	readonly cwd: string;
	readonly version: string;
	readonly permissionTimeoutMs: number;
	/** Server start time (ms epoch) for §3.4 uptime. */
	readonly startedAtMs: number;
	/**
	 * Single in-flight turn guard: the session whose turn is currently live.
	 * The turn driver sets/clears it; the permission bridge reads it to route
	 * a parked tool call to the correct session's event stream.
	 */
	activeTurnSessionId: string | null;
}

export interface ServeClioGactServerOptions {
	readonly port: number;
	readonly host?: string;
	readonly chat: GactChat;
	readonly session?: SessionContract;
	readonly toolRegistry: ToolRegistry;
	readonly providers?: ProvidersContract;
	readonly agents?: AgentsContract;
	readonly cwd: string;
	readonly version: string;
	readonly permissionTimeoutMs: number;
}

// ---------------------------------------------------------------------------
// Routing (node:http, no framework)
// ---------------------------------------------------------------------------

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "PATCH";

export interface RouteParams {
	readonly [key: string]: string;
}

export interface RouteRequest {
	readonly method: HttpMethod;
	/** Path params parsed from the matched pattern, e.g. { id, mid }. */
	readonly params: RouteParams;
	readonly query: URLSearchParams;
	/** Lazily reads + JSON-parses the body; throws -> 400 structured error. */
	json<T = unknown>(): Promise<T>;
	readonly headers: NodeJS.Dict<string | string[]>;
	readonly raw: IncomingMessage;
	/** The raw response object; only an SSE handler writes to it directly. */
	readonly res: ServerResponse;
}

export interface JsonResponse {
	readonly status: number;
	/** Serialized as JSON. ErrorEnvelope on 4xx/5xx. */
	readonly body: unknown;
	readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Return a JsonResponse for normal routes; return null only when the handler
 * has fully written the response itself (the SSE events endpoint).
 */
export type RouteHandler = (req: RouteRequest, ctx: GactServerContext) => Promise<JsonResponse | null>;

export interface RouteDef {
	readonly method: HttpMethod;
	/** Pattern with :params, e.g. "/v1/sessions/:id/messages/:mid". */
	readonly path: string;
	readonly handler: RouteHandler;
	/** true -> SSE: the router will not buffer or set a JSON content-type. */
	readonly sse?: boolean;
}

export type RouteTable = ReadonlyArray<RouteDef>;

/** Factory each module exports; server.ts assembles the tables in order. */
export type MountRoutes = (ctx: GactServerContext) => RouteTable;
