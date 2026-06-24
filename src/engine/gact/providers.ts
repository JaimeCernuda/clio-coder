/**
 * §6.12 providers / models / lm — the fidelity win.
 *
 * A GACT provider = one clio-coder target; the provider's models are that
 * target's discovered/configured/catalog models; `/v1/providers/lm` is the
 * active orchestrator target. Everything here reads through the providers
 * domain contract and the `src/domains/providers/index.js` barrel helpers
 * (no reaching into another domain's extension), and the orchestrator config
 * through `src/core/config.js` `readSettings`/`updateSettings`.
 *
 * Probing is network-bound and is performed by the orchestrator/CLI ahead of
 * serving (and on a refresh timer); these GET handlers read the already-probed
 * snapshot from `providers.list()` and NEVER probe on the hot path.
 *
 * The router in http.ts enforces literal-before-param ordering globally, so
 * `/v1/providers/lm` and `/v1/providers/:id/models` win over `/v1/providers/:id`
 * regardless of declaration order in this table.
 */

import { readSettings, updateSettings } from "../../core/config.js";
import type { TargetStatus } from "../../domains/providers/contract.js";
import {
	type CapabilityFlags,
	getRuntimeRegistry,
	isOrchestratorEligibleRuntime,
	modelCandidatesForStatus,
	type RuntimeAuth,
	type RuntimeDescriptor,
	resolveModelCapabilities,
} from "../../domains/providers/index.js";
import { registerBuiltinRuntimes } from "../../domains/providers/runtimes/builtins.js";
import { dependencyMissing, invalidRequest, notFound } from "./errors.js";
import type {
	GactServerContext,
	JsonResponse,
	LMProviderInfo,
	LMProviderPreset,
	LMProviderRequest,
	ModelCapabilitiesWire,
	ModelSource,
	ModelWire,
	ProviderModelsResponse,
	ProviderWire,
	RouteRequest,
	RouteTable,
} from "./types.js";

// ---------------------------------------------------------------------------
// Provider (= target) mapping
// ---------------------------------------------------------------------------

/** Derive the auth methods a target's runtime offers for the picker. */
function authMethodsForRuntime(runtime: RuntimeDescriptor | null): string[] {
	if (!runtime) return [];
	const auth: RuntimeAuth = runtime.auth;
	switch (auth) {
		case "api-key":
			return ["api_key"];
		case "oauth":
			return ["oauth"];
		case "none":
			return [];
		default:
			// aws-sdk / vertex-adc / claude-cli pass through verbatim.
			return [auth];
	}
}

/** Replicate `targets.ts:formatAuth` readiness without the colour formatting. */
function isAuthenticated(ctx: GactServerContext, status: TargetStatus): boolean {
	const runtime = status.runtime;
	if (!runtime) return false;
	if (runtime.auth !== "api-key" && runtime.auth !== "oauth") {
		// aws-sdk / vertex-adc / claude-cli / none are not key/oauth gated; treat
		// reachability as the readiness signal.
		return status.available;
	}
	const providers = ctx.providers;
	if (!providers) return false;
	return providers.auth.statusForTarget(status.target, runtime).available;
}

/** Environment variable keys that back this target's credentials, if any. */
function envKeysForStatus(status: TargetStatus): string[] {
	const keys: string[] = [];
	const targetEnv = status.target.auth?.apiKeyEnvVar;
	if (targetEnv) keys.push(targetEnv);
	const runtimeEnv = status.runtime?.credentialsEnvVar;
	if (runtimeEnv && !keys.includes(runtimeEnv)) keys.push(runtimeEnv);
	return keys;
}

function providerDescription(status: TargetStatus): string {
	const runtime = status.runtime;
	if (!runtime) return `unknown runtime '${status.target.runtime}'`;
	const tier = runtime.tier ? `${runtime.tier} ` : "";
	return `${tier}runtime ${runtime.displayName}`;
}

function providerToWire(ctx: GactServerContext, status: TargetStatus): ProviderWire {
	const runtime = status.runtime;
	return {
		id: status.target.id,
		name: runtime?.displayName ?? status.target.runtime,
		auth_methods: authMethodsForRuntime(runtime),
		is_authenticated: isAuthenticated(ctx, status),
		default_model: status.target.defaultModel ?? "",
		api_base: status.target.url ?? "(built-in)",
		env_keys: envKeysForStatus(status),
		description: providerDescription(status),
		metadata: {
			provider_kind: runtime?.tier ?? "unknown",
			runtime: status.target.runtime,
			requires_api_key: runtime?.auth === "api-key",
			supports_vision: status.capabilities.vision,
			tier: runtime?.tier ?? "unknown",
			available: status.available,
			reason: status.reason,
			health: status.health,
			pricing: status.target.pricing ?? null,
			gateway: status.target.gateway ?? false,
		},
	};
}

// ---------------------------------------------------------------------------
// Model mapping
// ---------------------------------------------------------------------------

function capabilitiesToWire(caps: CapabilityFlags): ModelCapabilitiesWire {
	return {
		chat: caps.chat,
		tools: caps.tools,
		reasoning: caps.reasoning,
		vision: caps.vision,
		audio: caps.audio,
		embeddings: caps.embeddings,
		rerank: caps.rerank,
		fim: caps.fim,
		...(caps.toolCallFormat !== undefined ? { toolCallFormat: caps.toolCallFormat } : {}),
		...(caps.thinkingFormat !== undefined ? { thinkingFormat: caps.thinkingFormat } : {}),
		...(caps.structuredOutputs !== undefined ? { structuredOutputs: caps.structuredOutputs !== "none" } : {}),
	};
}

/** Envelope-level source: live catalog vs static knowledge vs nothing. */
function modelSourceForStatus(status: TargetStatus, modelCount: number): ModelSource {
	if (status.discoveredModelsSource === "probe" || status.discoveredModelsSource === "cache") return "live";
	if (modelCount > 0) return "static_catalog";
	return "unavailable";
}

function buildModelsResponse(ctx: GactServerContext, status: TargetStatus): ProviderModelsResponse {
	const providers = ctx.providers;
	const candidates = modelCandidatesForStatus(status);
	const models: ModelWire[] = candidates.map((candidate) => {
		const caps = resolveModelCapabilities(status, candidate.id, providers?.knowledgeBase ?? null, {
			detectedReasoning: providers?.getDetectedReasoning(status.target.id, candidate.id) ?? null,
		});
		return {
			id: candidate.id,
			context_window: caps.contextWindow,
			max_tokens: caps.maxTokens,
			capabilities: capabilitiesToWire(caps),
			load_state: candidate.loadState ?? "-",
			source: candidate.source,
		};
	});
	const source = modelSourceForStatus(status, models.length);
	const response: ProviderModelsResponse = { models, source };
	if (source === "unavailable" && !status.available && status.reason) {
		return { ...response, error: status.reason };
	}
	return response;
}

// ---------------------------------------------------------------------------
// /v1/providers/lm — active orchestrator target
// ---------------------------------------------------------------------------

function lmPresets(ctx: GactServerContext): LMProviderPreset[] {
	const providers = ctx.providers;
	if (!providers) return [];
	const presets: LMProviderPreset[] = [];
	for (const status of providers.list()) {
		const runtime = status.runtime;
		if (!runtime || !isOrchestratorEligibleRuntime(runtime)) continue;
		presets.push({
			provider_id: status.target.id,
			name: runtime.displayName,
			model: status.target.defaultModel ?? "",
			api_base: status.target.url ?? "(built-in)",
			supports_vision: status.capabilities.vision,
		});
	}
	return presets;
}

function buildLmInfo(ctx: GactServerContext): LMProviderInfo {
	const settings = readSettings();
	const orchestrator = settings.orchestrator;
	const presets = lmPresets(ctx);
	const targetId = orchestrator.target;

	if (!targetId) {
		return {
			configured: false,
			provider: "",
			model: "",
			api_base: "",
			thinking_budget: orchestrator.thinkingLevel,
			state: "unconfigured",
			status_message: "no orchestrator target configured",
			error: "",
			presets,
		};
	}

	const status = ctx.providers?.list().find((entry) => entry.target.id === targetId) ?? null;
	if (!status) {
		return {
			configured: true,
			provider: targetId,
			model: orchestrator.model ?? "",
			api_base: "",
			thinking_budget: orchestrator.thinkingLevel,
			state: "error",
			status_message: `orchestrator target '${targetId}' is not a configured target`,
			error: "unknown_target",
			presets,
		};
	}

	const model = orchestrator.model ?? status.target.defaultModel ?? "";
	const ready = status.available && isAuthenticated(ctx, status);
	return {
		configured: true,
		provider: targetId,
		model,
		api_base: status.target.url ?? "(built-in)",
		thinking_budget: orchestrator.thinkingLevel,
		state: ready ? "ready" : status.available ? "configuring" : "error",
		status_message: ready ? "orchestrator target ready" : status.reason || "orchestrator target not ready",
		error: status.available ? "" : status.reason,
		presets,
	};
}

function applyLmRequest(ctx: GactServerContext, request: LMProviderRequest): JsonResponse {
	const targetId = request.provider?.trim();
	if (!targetId) {
		return invalidRequest("provider is required", { details: { field: "provider" } });
	}
	const target = ctx.providers?.getTarget(targetId);
	if (!target) {
		const available = ctx.providers?.list().map((entry) => entry.target.id) ?? [];
		return notFound(`unknown provider: ${targetId}`, { details: { available } });
	}
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const runtime = registry.get(target.runtime);
	if (!runtime) {
		return invalidRequest(`runtime '${target.runtime}' is not registered`, {
			details: { provider: targetId, runtime: target.runtime },
		});
	}
	if (!isOrchestratorEligibleRuntime(runtime)) {
		return invalidRequest(`provider '${targetId}' is not an HTTP/native orchestrator target`, {
			details: { provider: targetId, runtime: runtime.id },
		});
	}
	const model = request.model?.trim() || target.defaultModel || null;
	// v1: write orchestrator.* only; fleet (workers.default.*) is out of scope.
	updateSettings((fresh) => {
		fresh.orchestrator.target = targetId;
		fresh.orchestrator.model = model;
	});
	return { status: 200, body: buildLmInfo(ctx) };
}

// ---------------------------------------------------------------------------
// Route table
// ---------------------------------------------------------------------------

export function mountProviderRoutes(ctx: GactServerContext): RouteTable {
	const requireProviders = (): JsonResponse | null =>
		ctx.providers ? null : dependencyMissing("providers domain is not available");

	return [
		{
			method: "GET",
			path: "/v1/providers",
			handler: async (): Promise<JsonResponse> => {
				const gate = requireProviders();
				if (gate) return gate;
				const providers = (ctx.providers as NonNullable<GactServerContext["providers"]>).list();
				return { status: 200, body: { providers: providers.map((status) => providerToWire(ctx, status)) } };
			},
		},
		{
			method: "GET",
			path: "/v1/providers/lm",
			handler: async (): Promise<JsonResponse> => {
				const gate = requireProviders();
				if (gate) return gate;
				return { status: 200, body: buildLmInfo(ctx) };
			},
		},
		{
			method: "PUT",
			path: "/v1/providers/lm",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const gate = requireProviders();
				if (gate) return gate;
				let body: LMProviderRequest;
				try {
					body = await req.json<LMProviderRequest>();
				} catch {
					return invalidRequest("request body must be valid JSON");
				}
				if (body === null || typeof body !== "object") {
					return invalidRequest("request body must be a JSON object");
				}
				return applyLmRequest(ctx, body);
			},
		},
		{
			method: "GET",
			path: "/v1/providers/:id/models",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const gate = requireProviders();
				if (gate) return gate;
				const providers = ctx.providers as NonNullable<GactServerContext["providers"]>;
				const status = providers.list().find((entry) => entry.target.id === req.params.id);
				if (!status) {
					return notFound(`unknown provider: ${req.params.id}`, {
						details: { available: providers.list().map((entry) => entry.target.id) },
					});
				}
				return { status: 200, body: buildModelsResponse(ctx, status) };
			},
		},
		{
			method: "GET",
			path: "/v1/providers/:id",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const gate = requireProviders();
				if (gate) return gate;
				const providers = ctx.providers as NonNullable<GactServerContext["providers"]>;
				const status = providers.list().find((entry) => entry.target.id === req.params.id);
				if (!status) {
					return notFound(`unknown provider: ${req.params.id}`, {
						details: { available: providers.list().map((entry) => entry.target.id) },
					});
				}
				return { status: 200, body: providerToWire(ctx, status) };
			},
		},
	];
}
