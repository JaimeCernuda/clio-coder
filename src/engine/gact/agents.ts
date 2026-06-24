/**
 * §6.5 agents + §6.13 commands — clio-coder's agent recipes/fleet and slash
 * commands.
 *
 * A GACT agent = a clio-coder agent recipe (normalized AgentSpec from the
 * agents domain). The list mirrors the `clio agents` CLI default: user-visible
 * specs only (`isUserVisibleAgent`), with the prompt `body` dropped from the
 * wire. Commands come from the pure slash-command reference (`commandReference`),
 * which needs no domain load, so the §6.13 route is always serviceable.
 *
 * Boundary note: agent specs are consumed through `ctx.agents` (the
 * AgentsContract instance the orchestrator builds); the command reference is
 * imported from the interactive slash-command registry, which carries no domain
 * or pi dependency. Nothing here re-implements domain logic.
 */

import type { AgentSpec } from "../../domains/agents/spec.js";
import { isUserVisibleAgent } from "../../domains/agents/spec.js";
import { commandReference } from "../../interactive/slash-commands.js";
import { dependencyMissing, notFound } from "./errors.js";
import type {
	AgentCapabilityRef,
	AgentDef,
	CommandRow,
	GactServerContext,
	JsonResponse,
	RouteRequest,
	RouteTable,
} from "./types.js";

/** §6.5 latency class → numeric tier (fast=1, balanced=2, deep=3). */
function tierForLatencyClass(latencyClass: AgentSpec["latencyClass"]): number {
	switch (latencyClass) {
		case "fast":
			return 1;
		case "balanced":
			return 2;
		case "deep":
			return 3;
		default:
			return 2;
	}
}

/**
 * Derive the §6.5 capability_refs list from an agent's declared tools and
 * skills. Each tool/skill becomes a `{kind, id, title, source, status}` ref so
 * the desktop can render an agent's surface without re-deriving it.
 */
function capabilityRefsForSpec(spec: AgentSpec): ReadonlyArray<AgentCapabilityRef> {
	const refs: AgentCapabilityRef[] = [];
	for (const tool of spec.tools) {
		refs.push({
			kind: "tool",
			id: tool,
			title: tool,
			source: spec.source,
			status: "available",
			metadata: {},
		});
	}
	for (const skill of spec.skills) {
		refs.push({
			kind: "skill",
			id: skill,
			title: skill,
			source: spec.source,
			status: "available",
			metadata: {},
		});
	}
	return refs;
}

/** Map a normalized clio-coder AgentSpec to the §6.5 AgentDef wire shape. */
function agentToWire(spec: AgentSpec): AgentDef {
	return {
		id: spec.id,
		title: spec.name,
		description: spec.description,
		source: spec.source,
		tools: spec.tools,
		skills: spec.skills,
		tier: tierForLatencyClass(spec.latencyClass),
		specialization: spec.category,
		keywords: spec.tags,
		capability_refs: capabilityRefsForSpec(spec),
		enabled: true,
		validation_errors: [],
		metadata: {
			category: spec.category,
			capabilityClass: spec.capabilityClass,
			latencyClass: spec.latencyClass,
			audience: spec.audience,
			output: spec.output,
			filepath: spec.filepath,
		},
	};
}

export function mountAgentRoutes(ctx: GactServerContext): RouteTable {
	return [
		{
			method: "GET",
			path: "/v1/agents",
			handler: async (): Promise<JsonResponse> => {
				if (!ctx.agents) {
					return dependencyMissing("agents domain not available", { details: { capability: "agents" } });
				}
				const specs = ctx.agents.listSpecs().filter(isUserVisibleAgent);
				return { status: 200, body: { agents: specs.map(agentToWire) } };
			},
		},
		{
			method: "GET",
			path: "/v1/agents/:id",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				if (!ctx.agents) {
					return dependencyMissing("agents domain not available", { details: { capability: "agents" } });
				}
				const id = req.params.id;
				const spec = id ? ctx.agents.getSpec(id) : undefined;
				if (!spec || !isUserVisibleAgent(spec)) {
					const available = ctx.agents
						.listSpecs()
						.filter(isUserVisibleAgent)
						.map((s) => s.id);
					return notFound(`unknown agent: ${id ?? ""}`, { details: { available } });
				}
				return { status: 200, body: agentToWire(spec) };
			},
		},
	];
}

/** Map a slash-command reference entry to the §6.13 CommandRow wire shape. */
function commandToWire(entry: ReturnType<typeof commandReference>[number]): CommandRow {
	return {
		id: `/${entry.name}`,
		title: entry.name,
		description: entry.description,
		source: "builtin",
		status: "available",
		enabled: true,
		error: "",
		metadata: { aliases: entry.aliases, usage: entry.usage },
	};
}

export function mountCommandRoutes(_ctx: GactServerContext): RouteTable {
	return [
		{
			method: "GET",
			path: "/v1/commands",
			handler: async (): Promise<JsonResponse> => {
				const commands = commandReference().map(commandToWire);
				return { status: 200, body: { commands } };
			},
		},
	];
}
