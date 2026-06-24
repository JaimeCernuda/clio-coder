/**
 * §6.2 sessions, §6.3 messages, §7 SSE events, §6.11 permissions.
 *
 * Owned by impl:sessions. This module mounts the session/message/event/
 * permission route tables and carries the turn driver that reuses
 * clio-coder's own chat loop (the same pattern as engine/acp/server.ts:
 * subscribe before submit, unsubscribe in finally, error-as-state). The
 * chat-loop native events (`text_delta`, `thinking_delta`,
 * `tool_execution_start/end`, `message_start/end`, `agent_start/end`, and
 * the ACP-dropped `retry_status` / `clio_plan_update`) are mapped onto the
 * §7.3 GACT SSE event vocabulary and published on the §7 event bus.
 *
 * A clio-coder process drives a single live chat loop, so the GACT server is
 * single-session-pinned to whatever session the chat loop currently owns
 * (mirroring the ACP server's single-session-per-process model). Session
 * CRUD/list flows through the SessionContract; the live turn + event stream
 * flow through the chat loop. Cost/usage is live-aggregated in the turn
 * driver from `message_end`/`agent_end` (never read from SessionContract),
 * keeping `cost_tracking:true` honest.
 *
 * Boundary: type-only against the domain contracts; the turn is driven via
 * the structural `GactChat` surface, never the concrete ChatLoop, and no pi
 * SDK is value-imported.
 */

import { randomUUID } from "node:crypto";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import type { SessionContract, SessionMeta } from "../../domains/session/contract.js";
import type { ToolRegistry } from "../../tools/registry.js";
import { WORKSPACE_ID } from "./capabilities.js";
import { dependencyMissing, internalError, invalidRequest, notFound } from "./errors.js";
import type { GactEventBus, SessionSnapshot } from "./events.js";
import type {
	GactChat,
	GactServerContext,
	JsonResponse,
	Message,
	MessageTokens,
	Part,
	PostMessageResponse,
	RouteRequest,
	RouteTable,
	Session,
	SessionStatus,
} from "./types.js";

// ---------------------------------------------------------------------------
// Small helpers (mirrors of engine/acp/server.ts utilities)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Read a path param the router guaranteed by matching the pattern. The router
 * only invokes a handler when every `:param` in its path matched, so the value
 * is always present; this narrows `string | undefined` (noUncheckedIndexedAccess)
 * to `string` without a non-null assertion at every call site.
 */
function param(req: RouteRequest, name: string): string {
	return req.params[name] ?? "";
}

function eventRecord(value: unknown): Record<string, unknown> & { type?: unknown } {
	return isRecord(value) ? value : {};
}

function nowIso(): string {
	return new Date().toISOString();
}

function finite(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function eventString(event: Record<string, unknown>, ...keys: string[]): string | undefined {
	for (const key of keys) {
		const value = event[key];
		if (typeof value === "string" && value.length > 0) return value;
	}
	return undefined;
}

function eventTextDelta(event: Record<string, unknown>): string {
	const direct = eventString(event, "delta", "text");
	if (direct !== undefined) return direct;
	const assistantEvent = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : null;
	if (assistantEvent && typeof assistantEvent.delta === "string") return assistantEvent.delta;
	return "";
}

/** Collapse arbitrary tool result payloads to a bounded display string. */
function outputText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!isRecord(value)) return value === undefined ? "" : String(value);
	if (Array.isArray(value.content)) return contentText(value.content);
	if (typeof value.output === "string") return value.output;
	if (typeof value.text === "string") return value.text;
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

function contentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
	if (!isRecord(value)) return "";
	if (value.type === "text" && typeof value.text === "string") return value.text;
	if (Array.isArray(value.content)) return contentText(value.content);
	if (typeof value.content === "string") return value.content;
	return "";
}

function assistantText(message: unknown): string {
	if (!isRecord(message) || message.role !== "assistant") return "";
	return contentText(message.content);
}

function assistantThinking(message: unknown): string {
	if (!isRecord(message) || message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content
		.map((block) => {
			if (!isRecord(block)) return "";
			if (block.type === "thinking" && typeof block.thinking === "string") return block.thinking;
			if (block.type === "thinking" && typeof block.text === "string") return block.text;
			return "";
		})
		.filter(Boolean)
		.join("");
}

// ---------------------------------------------------------------------------
// Per-turn accumulator: live usage/cost aggregation + open-part tracking
// ---------------------------------------------------------------------------

interface TurnUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
}

function emptyUsage(): TurnUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

function mergeUsage(into: TurnUsage, usage: unknown): void {
	if (!isRecord(usage)) return;
	into.input +=
		finite(usage.input) + finite(usage.inputTokens) + finite(usage.input_tokens) + finite(usage.prompt_tokens);
	into.output +=
		finite(usage.output) + finite(usage.outputTokens) + finite(usage.output_tokens) + finite(usage.completion_tokens);
	into.cacheRead += finite(usage.cacheRead) + finite(usage.cacheReadTokens) + finite(usage.cache_read_tokens);
	into.cacheWrite += finite(usage.cacheWrite) + finite(usage.cacheWriteTokens) + finite(usage.cache_write_tokens);
	into.reasoning += finite(usage.reasoning) + finite(usage.reasoningTokens) + finite(usage.reasoning_tokens);
}

function mergeMessageUsage(into: TurnUsage, message: unknown, seen: WeakSet<object>): void {
	if (!isRecord(message)) return;
	if (seen.has(message)) return;
	seen.add(message);
	mergeUsage(into, message.usage);
}

function usageToTokens(usage: TurnUsage): MessageTokens {
	return { input: usage.input, output: usage.output, cache_read: usage.cacheRead, cache_write: usage.cacheWrite };
}

/**
 * Rough per-turn cost estimate. clio-coder bills via the observability domain
 * downstream; the GACT turn driver does not have a price table on the hot
 * path, so it surfaces a usage-derived figure only when the chat loop carries
 * an explicit cost on the run. Defaults to 0.0 (honest: tokens are real, the
 * dollar figure is best-effort) so `cost_tracking:true` never lies about the
 * token rollup even when pricing is absent.
 */
function turnCostUsd(messages: ReadonlyArray<unknown>): number {
	let cost = 0;
	for (const message of messages) {
		if (isRecord(message)) {
			cost += finite(message.costUsd) + finite(message.cost_usd) + finite(message.cost);
		}
	}
	return cost;
}

interface OpenPart {
	id: string;
	type: "text" | "thinking";
	/** Chars already streamed as deltas, so message_end only flushes the tail. */
	sent: number;
}

/**
 * The live state of one assistant turn. Mirrors engine/acp/server.ts
 * `ActivePrompt`: error-as-state (read message_end/agent_end, never rely on
 * submit() rejecting), with the open text/thinking parts and the usage merge.
 */
class TurnState {
	cancelled = false;
	errored = false;
	errorMessage: string | undefined;
	stopReason = "end_turn";
	readonly usage = emptyUsage();
	readonly usageMessages = new WeakSet<object>();
	messageCreated = false;
	readonly messageId: string;
	textPart: OpenPart | null = null;
	thinkingPart: OpenPart | null = null;
	/** Tool calls whose started event fired, to dedupe completion. */
	readonly toolStarts = new Map<string, number>();

	constructor(messageId: string) {
		this.messageId = messageId;
	}
}

// ---------------------------------------------------------------------------
// Session view: project a SessionMeta (or the live chat session) to wire shape
// ---------------------------------------------------------------------------

/** Status of the live turn for the pinned session, tracked by the driver. */
interface LiveState {
	status: SessionStatus;
	updatedAt: string;
}

function modelRefFromMeta(meta: SessionMeta | null): Session["model"] {
	return {
		provider_id: meta?.target ?? "",
		model_id: meta?.model ?? "",
		variant: null,
	};
}

function sessionTitle(meta: SessionMeta): string {
	if (typeof meta.name === "string" && meta.name.trim().length > 0) return meta.name.trim();
	const preview = typeof meta.firstMessagePreview === "string" ? meta.firstMessagePreview.trim() : "";
	if (preview.length > 0) return preview.slice(0, 80);
	return `session ${meta.id.slice(0, 8)}`;
}

function metaToSession(meta: SessionMeta, status: SessionStatus, usage: TurnUsage | null, cost: number): Session {
	const created = meta.createdAt ?? nowIso();
	const updated = meta.lastActivityAt ?? meta.endedAt ?? created;
	return {
		id: meta.id,
		workspace_id: WORKSPACE_ID,
		title: sessionTitle(meta),
		status,
		created_at: created,
		updated_at: updated,
		message_count: typeof meta.messageCount === "number" ? meta.messageCount : 0,
		parent_session_id: meta.parentSessionId ?? null,
		model: modelRefFromMeta(meta),
		agent: { id: "main", mode: null },
		tokens_input: usage?.input ?? 0,
		tokens_output: usage?.output ?? 0,
		cost_usd: cost,
		mode: null,
		edit_mode: null,
		routing_mode: null,
		metadata: {},
		archived: false,
	};
}

// ---------------------------------------------------------------------------
// Driver: owns the live-turn state + the chat-loop -> SSE event mapping.
// One driver per server; the chat loop is single-flight.
// ---------------------------------------------------------------------------

class SessionDriver {
	private readonly chat: GactChat;
	private readonly events: GactEventBus;
	private readonly ctx: GactServerContext;
	/** Cumulative usage/cost across all turns of the pinned live session. */
	private readonly liveUsage = emptyUsage();
	private liveCost = 0;
	private readonly live: LiveState = { status: "idle", updatedAt: nowIso() };

	constructor(ctx: GactServerContext) {
		this.ctx = ctx;
		this.chat = ctx.chat;
		this.events = ctx.events;
	}

	liveSessionId(): string | null {
		return this.chat.getSessionId();
	}

	cumulativeUsage(): TurnUsage {
		return this.liveUsage;
	}

	cumulativeCost(): number {
		return this.liveCost;
	}

	statusFor(sessionId: string): SessionStatus {
		return sessionId === this.liveSessionId() ? this.live.status : "idle";
	}

	snapshotFor(sessionId: string): SessionSnapshot {
		const isLive = sessionId === this.liveSessionId();
		return {
			status: isLive ? this.live.status : "idle",
			updatedAt: isLive ? this.live.updatedAt : nowIso(),
			serverVersion: this.ctx.version,
		};
	}

	private setStatus(sessionId: string, status: SessionStatus, extra?: Record<string, unknown>): void {
		const prev = this.live.status;
		this.live.status = status;
		this.live.updatedAt = nowIso();
		this.events.emit({
			type: "session.status_changed",
			sessionId,
			payload: { session_id: sessionId, status, prev_status: prev, ...(extra ?? {}) },
		});
	}

	/**
	 * Drive one turn. Subscribes to the chat loop, acks immediately with the
	 * synthetic assistant message id, runs submit() in the background, and
	 * unsubscribes in finally. Returns the ack (the assistant message id the
	 * §7 stream will carry). Mirrors engine/acp/server.ts session/prompt.
	 */
	async runTurn(sessionId: string, text: string): Promise<PostMessageResponse> {
		const acceptedAt = nowIso();
		// Steer into an in-flight turn rather than starting a second one.
		if (this.chat.isStreaming()) {
			// A turn is already live: deliver the text as a steer so it lands
			// before the next model turn rather than starting a second turn.
			// Either way the user prompt frame is surfaced for the client.
			this.emitUserMessage(sessionId, text);
			this.chat.steer?.(text);
			return { message_id: sessionId, accepted_at: acceptedAt };
		}

		this.emitUserMessage(sessionId, text);
		const state = new TurnState(`msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`);
		this.ctx.activeTurnSessionId = sessionId;
		this.setStatus(sessionId, "running");

		const unsubscribe = this.chat.onEvent((event) => this.onChatEvent(sessionId, state, event));
		// Fire the turn in the background; the SSE stream carries the result.
		void (async (): Promise<void> => {
			try {
				await this.chat.submit(text);
			} catch (err) {
				if (!state.errored) {
					state.errored = true;
					state.errorMessage = err instanceof Error ? err.message : String(err);
				}
			} finally {
				unsubscribe();
				this.finishTurn(sessionId, state);
				if (this.ctx.activeTurnSessionId === sessionId) this.ctx.activeTurnSessionId = null;
			}
		})();

		return { message_id: state.messageId, accepted_at: acceptedAt };
	}

	cancel(sessionId: string): void {
		try {
			this.chat.cancel();
		} catch {
			// best-effort; cancel on a non-streaming loop is a no-op
		}
		this.setStatus(sessionId, "cancelled");
	}

	private emitUserMessage(sessionId: string, text: string): void {
		const message: Message = {
			id: `msg_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
			session_id: sessionId,
			role: "user",
			created_at: nowIso(),
			updated_at: nowIso(),
			parts: [{ id: `part_${randomUUID().slice(0, 8)}`, type: "text", metadata: {}, text }],
			tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
			cost_usd: 0,
			stop_reason: null,
			metadata: {},
		};
		this.events.emit({ type: "message.created", sessionId, payload: { message } });
	}

	/** Ensure the assistant message frame exists before its first part. */
	private ensureMessage(sessionId: string, state: TurnState): void {
		if (state.messageCreated) return;
		state.messageCreated = true;
		const message: Message = {
			id: state.messageId,
			session_id: sessionId,
			role: "assistant",
			created_at: nowIso(),
			updated_at: nowIso(),
			parts: [],
			tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
			cost_usd: 0,
			stop_reason: null,
			metadata: {},
		};
		this.events.emit({ type: "message.created", sessionId, payload: { message } });
	}

	private openTextPart(sessionId: string, state: TurnState, kind: "text" | "thinking"): OpenPart {
		const existing = kind === "text" ? state.textPart : state.thinkingPart;
		if (existing) return existing;
		this.ensureMessage(sessionId, state);
		const part: OpenPart = { id: `part_${randomUUID().slice(0, 8)}`, type: kind, sent: 0 };
		if (kind === "text") state.textPart = part;
		else state.thinkingPart = part;
		const wirePart: Part = {
			id: part.id,
			type: kind,
			metadata: {},
			...(kind === "text" ? { text: "" } : { thinking: "" }),
		};
		this.events.emit({ type: "message.part.added", sessionId, payload: { message_id: state.messageId, part: wirePart } });
		return part;
	}

	private appendDelta(sessionId: string, state: TurnState, kind: "text" | "thinking", delta: string): void {
		if (delta.length === 0) return;
		const part = this.openTextPart(sessionId, state, kind);
		part.sent += delta.length;
		const key = kind === "text" ? "text_append" : "thinking_append";
		this.events.emit({
			type: "message.part.delta",
			sessionId,
			payload: { message_id: state.messageId, part_id: part.id, delta: { [key]: delta } },
		});
	}

	private completePart(sessionId: string, state: TurnState, part: OpenPart | null): void {
		if (!part) return;
		this.events.emit({
			type: "message.part.completed",
			sessionId,
			payload: { message_id: state.messageId, part_id: part.id },
		});
	}

	/** chat-loop native event -> §7.3 GACT SSE events. */
	private onChatEvent(sessionId: string, state: TurnState, rawEvent: unknown): void {
		const event = eventRecord(rawEvent);
		switch (event.type) {
			case "agent_start": {
				// ACP-dropped: carry as a running status transition.
				this.ctx.activeTurnSessionId = sessionId;
				if (this.live.status !== "running") this.setStatus(sessionId, "running");
				return;
			}
			case "message_start": {
				this.ensureMessage(sessionId, state);
				return;
			}
			case "text_delta": {
				this.appendDelta(sessionId, state, "text", eventTextDelta(event));
				return;
			}
			case "thinking_delta": {
				this.appendDelta(sessionId, state, "thinking", eventTextDelta(event));
				return;
			}
			case "tool_execution_start": {
				this.onToolStart(sessionId, state, event);
				return;
			}
			case "tool_execution_end": {
				this.onToolEnd(sessionId, state, event);
				return;
			}
			case "retry_status": {
				// ACP-dropped: surface the retry phase as a running status event.
				this.onRetryStatus(sessionId, event);
				return;
			}
			case "clio_plan_update": {
				// ACP-dropped: ride the plan as a text part with metadata.kind="plan".
				this.onPlanUpdate(sessionId, state, event);
				return;
			}
			case "message_end": {
				this.onMessageEnd(sessionId, state, event);
				return;
			}
			case "agent_end": {
				this.onAgentEnd(state, event);
				return;
			}
			case "notice": {
				this.onNotice(sessionId, event);
				return;
			}
			default:
				// queue_update / agent_status / message_update etc.: out of v1 scope.
				return;
		}
	}

	private onToolStart(sessionId: string, state: TurnState, event: Record<string, unknown>): void {
		this.ensureMessage(sessionId, state);
		const callId = eventString(event, "toolCallId") ?? `tool_${randomUUID().slice(0, 8)}`;
		const toolName = eventString(event, "toolName") ?? "tool";
		state.toolStarts.set(callId, Date.now());
		const args = isRecord(event.args) ? event.args : {};
		const part: Part = {
			id: `part_${randomUUID().slice(0, 8)}`,
			type: "tool_call",
			metadata: {},
			call_id: callId,
			tool_name: toolName,
			input: args,
		};
		this.events.emit({ type: "message.part.added", sessionId, payload: { message_id: state.messageId, part } });
		this.events.emit({
			type: "tool.call.started",
			sessionId,
			payload: { call_id: callId, tool_name: toolName, telemetry_source: "live_observer" },
		});
	}

	private onToolEnd(sessionId: string, state: TurnState, event: Record<string, unknown>): void {
		const callId = eventString(event, "toolCallId") ?? `tool_${randomUUID().slice(0, 8)}`;
		const toolName = eventString(event, "toolName") ?? "tool";
		const startedAt = state.toolStarts.get(callId);
		state.toolStarts.delete(callId);
		const durationMs = finite(event.durationMs) || (startedAt !== undefined ? Math.max(0, Date.now() - startedAt) : 0);
		const isError = event.isError === true;
		const output = outputText(event.result);
		const resultPart: Part = {
			id: `part_${randomUUID().slice(0, 8)}`,
			type: "tool_result",
			metadata: {},
			call_id: callId,
			is_error: isError,
			duration_ms: durationMs,
			content:
				output.length > 0 ? [{ id: `part_${randomUUID().slice(0, 8)}`, type: "text", metadata: {}, text: output }] : [],
		};
		this.events.emit({
			type: "message.part.completed",
			sessionId,
			payload: { message_id: state.messageId, part_id: resultPart.id, part: resultPart },
		});
		this.events.emit({
			type: "tool.call.completed",
			sessionId,
			payload: {
				call_id: callId,
				tool_name: toolName,
				is_error: isError,
				duration_ms: durationMs,
				result_summary: asString(event.resultSummary) || output.slice(0, 240),
			},
		});
	}

	private onRetryStatus(sessionId: string, event: Record<string, unknown>): void {
		const status = isRecord(event.status) ? event.status : {};
		this.events.emit({
			type: "session.status_changed",
			sessionId,
			payload: {
				session_id: sessionId,
				status: "running",
				prev_status: this.live.status,
				retry: {
					phase: asString(status.phase) || "retrying",
					attempt: finite(status.attempt),
					max_attempts: finite(status.maxAttempts),
					...(typeof status.errorMessage === "string" ? { error_message: status.errorMessage } : {}),
					...(finite(status.seconds) > 0 ? { seconds: finite(status.seconds) } : {}),
				},
			},
		});
	}

	private onPlanUpdate(sessionId: string, state: TurnState, event: Record<string, unknown>): void {
		this.ensureMessage(sessionId, state);
		const rendered = renderPlan(event.payload ?? event);
		const part: Part = {
			id: `part_${randomUUID().slice(0, 8)}`,
			type: "text",
			metadata: { kind: "plan" },
			text: rendered,
		};
		this.events.emit({ type: "message.part.added", sessionId, payload: { message_id: state.messageId, part } });
		this.events.emit({
			type: "message.part.completed",
			sessionId,
			payload: { message_id: state.messageId, part_id: part.id },
		});
	}

	private onNotice(sessionId: string, event: Record<string, unknown>): void {
		// Advisory: do not change status, just surface the notice.
		this.events.emit({
			type: "session.status_changed",
			sessionId,
			payload: {
				session_id: sessionId,
				status: this.live.status,
				prev_status: this.live.status,
				notice: { level: asString(event.level) || "info", text: asString(event.text) },
			},
		});
	}

	private onMessageEnd(sessionId: string, state: TurnState, event: Record<string, unknown>): void {
		const message = event.message;
		mergeMessageUsage(state.usage, message, state.usageMessages);
		applyStopReason(state, message);

		// Flush any thinking/text tail not yet streamed, then complete the parts.
		const thinking = assistantThinking(message);
		if (state.thinkingPart && thinking.length > state.thinkingPart.sent) {
			this.appendDelta(sessionId, state, "thinking", thinking.slice(state.thinkingPart.sent));
		}
		const text = assistantText(message);
		if (text.length > 0 && state.textPart === null) {
			// A non-streaming runtime delivered the whole message at once.
			this.appendDelta(sessionId, state, "text", text);
		} else if (state.textPart && text.length > state.textPart.sent) {
			this.appendDelta(sessionId, state, "text", text.slice(state.textPart.sent));
		}
		this.completePart(sessionId, state, state.thinkingPart);
		this.completePart(sessionId, state, state.textPart);
		state.thinkingPart = null;
		state.textPart = null;

		const cost = turnCostUsd([message]);
		this.liveCost += cost;
		this.events.emit({
			type: "message.completed",
			sessionId,
			payload: {
				message_id: state.messageId,
				stop_reason: state.errored ? "error" : state.stopReason,
				tokens: usageToTokens(state.usage),
				cost_usd: cost,
				...(state.errored
					? {
							error_info: {
								error: "internal_error",
								message: state.errorMessage ?? "turn failed",
								details: {},
								recoverable: true,
							},
						}
					: {}),
			},
		});
	}

	private onAgentEnd(state: TurnState, event: Record<string, unknown>): void {
		const messages = Array.isArray(event.messages) ? event.messages : [];
		for (const message of messages) mergeMessageUsage(state.usage, message, state.usageMessages);
		const last = [...messages].reverse().find((m) => isRecord(m) && m.role === "assistant");
		if (last !== undefined) applyStopReason(state, last);
		// Fold this turn's usage into the session-cumulative rollup.
		this.liveUsage.input += state.usage.input;
		this.liveUsage.output += state.usage.output;
		this.liveUsage.cacheRead += state.usage.cacheRead;
		this.liveUsage.cacheWrite += state.usage.cacheWrite;
		this.liveUsage.reasoning += state.usage.reasoning;
	}

	/** Final status transition once submit() resolves (or throws). */
	private finishTurn(sessionId: string, state: TurnState): void {
		const status: SessionStatus = state.cancelled ? "cancelled" : state.errored ? "error" : "idle";
		this.setStatus(sessionId, status);
	}
}

function applyStopReason(state: TurnState, message: unknown): void {
	const raw = isRecord(message) ? message.stopReason : undefined;
	if (raw === "error") {
		state.errored = true;
		const explicit = isRecord(message) && typeof message.errorMessage === "string" ? message.errorMessage : "";
		const text = explicit.length > 0 ? explicit : assistantText(message);
		if (text.length > 0) state.errorMessage = text;
		return;
	}
	if (raw === "cancelled" || raw === "aborted") {
		state.cancelled = true;
		state.stopReason = "cancelled";
		return;
	}
	state.errored = false;
	state.stopReason = typeof raw === "string" && raw.length > 0 ? raw : "end_turn";
}

/** Render a clio_plan_update payload to a readable text block. */
function renderPlan(payload: unknown): string {
	if (typeof payload === "string") return payload;
	if (!isRecord(payload)) return "";
	const entries = payload.entries ?? payload.steps ?? payload.plan;
	if (Array.isArray(entries)) {
		const lines = entries.map((entry) => {
			if (typeof entry === "string") return `- ${entry}`;
			if (isRecord(entry)) {
				const status = asString(entry.status);
				const content = asString(entry.content) || asString(entry.title) || asString(entry.text);
				const mark = status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]";
				return `${mark} ${content}`.trim();
			}
			return "";
		});
		const text = lines.filter(Boolean).join("\n");
		if (text.length > 0) return text;
	}
	try {
		return JSON.stringify(payload);
	} catch {
		return "";
	}
}

// ---------------------------------------------------------------------------
// Permission bridge: toolRegistry parked-call chain <-> §6.11 modal flow
// ---------------------------------------------------------------------------

interface PendingPermission {
	readonly id: string;
	readonly sessionId: string;
	readonly call: ClassifierCall;
	readonly decision: SafetyDecision;
	readonly summary: string;
	readonly createdAt: string;
	resolve(action: PermissionAction): void;
}

type PermissionAction = "allow" | "deny" | "allow_session" | "allow_workspace";

/**
 * Bridges the tool registry's parked-call confirmation chain to the §6.11
 * permission REST modal. Mirrors engine/acp/server.ts installPermissionBridge:
 * requests are serialized through a promise chain so two parked calls never
 * race; each parks a pending record (resolved by POST /v1/permissions/{id})
 * and emits permission.requested / permission.resolved on the event bus.
 */
class PermissionBridge {
	private readonly toolRegistry: ToolRegistry;
	private readonly events: GactEventBus;
	private readonly activeSessionId: () => string | null;
	private readonly setStatus: (sessionId: string, status: SessionStatus) => void;
	private readonly pending = new Map<string, PendingPermission>();
	private chain: Promise<void> = Promise.resolve();
	private sequence = 0;
	private readonly unregister: () => void;

	constructor(input: {
		toolRegistry: ToolRegistry;
		events: GactEventBus;
		activeSessionId: () => string | null;
		setStatus: (sessionId: string, status: SessionStatus) => void;
	}) {
		this.toolRegistry = input.toolRegistry;
		this.events = input.events;
		this.activeSessionId = input.activeSessionId;
		this.setStatus = input.setStatus;
		this.unregister = this.toolRegistry.onPermissionRequired((call, decision) => {
			const run = (): Promise<void> => this.handle(call, decision);
			this.chain = this.chain.then(run, run);
		});
	}

	/**
	 * List tracked permission requests. Every tracked record is pending (a
	 * resolved record is dropped from the registry immediately), so `status=all`
	 * and `status=pending` return the same set today; the query is accepted for
	 * forward-compatibility but does not narrow.
	 */
	list(sessionId: string | null): ReadonlyArray<Record<string, unknown>> {
		const rows: Array<Record<string, unknown>> = [];
		for (const record of this.pending.values()) {
			if (sessionId && record.sessionId !== sessionId) continue;
			rows.push(this.toWire(record));
		}
		return rows;
	}

	get(id: string): Record<string, unknown> | null {
		const record = this.pending.get(id);
		return record ? this.toWire(record) : null;
	}

	/** Resolve a pending permission from a POST /v1/permissions/{id}. */
	resolve(id: string, action: PermissionAction): boolean {
		const record = this.pending.get(id);
		if (!record) return false;
		record.resolve(action);
		return true;
	}

	dispose(): void {
		this.unregister();
		for (const record of this.pending.values()) {
			record.resolve("deny");
		}
		this.pending.clear();
	}

	private handle(call: ClassifierCall, decision: SafetyDecision): Promise<void> {
		const sessionId = this.activeSessionId();
		if (!sessionId) {
			this.toolRegistry.cancelParkedCalls("GACT permission requested with no active session");
			return Promise.resolve();
		}
		const id = `perm_${++this.sequence}_${randomUUID().slice(0, 8)}`;
		this.setStatus(sessionId, "waiting_permission");
		return new Promise<void>((resolveOuter) => {
			const record: PendingPermission = {
				id,
				sessionId,
				call,
				decision,
				summary: permissionSummary(call),
				createdAt: nowIso(),
				resolve: (action: PermissionAction): void => {
					if (!this.pending.has(id)) return;
					this.pending.delete(id);
					void this.apply(sessionId, record, action).finally(resolveOuter);
				},
			};
			this.pending.set(id, record);
			this.events.emit({
				type: "permission.requested",
				sessionId,
				payload: { permission: this.toWire(record) },
			});
		});
	}

	private async apply(sessionId: string, record: PendingPermission, action: PermissionAction): Promise<void> {
		const allowed = action === "allow" || action === "allow_session" || action === "allow_workspace";
		try {
			if (allowed) {
				await this.toolRegistry.resumeParkedCalls({
					actionClass: record.decision.classification.actionClass,
					requestedBy: "gact-client",
				});
			} else {
				this.toolRegistry.cancelParkedCalls("GACT client denied this tool call");
			}
		} catch (err) {
			this.toolRegistry.cancelParkedCalls(
				`GACT permission resolution failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			this.events.emit({
				type: "permission.resolved",
				sessionId,
				payload: { permission_id: record.id, action },
			});
			// Restore running state if no further permission is pending.
			if (this.pending.size === 0) this.setStatus(sessionId, "running");
		}
	}

	private toWire(record: PendingPermission): Record<string, unknown> {
		return {
			id: record.id,
			session_id: record.sessionId,
			subsession_id: null,
			tool_call: {
				call_id: record.id,
				tool_name: record.call.tool,
				server_id: null,
				input: record.call.args ?? {},
				annotations: {},
			},
			summary: record.summary,
			created_at: record.createdAt,
		};
	}
}

function permissionSummary(call: ClassifierCall): string {
	const command = isRecord(call.args) ? call.args.command : undefined;
	if (typeof command === "string" && command.length > 0) return `Run: ${command.slice(0, 200)}`;
	const path = isRecord(call.args) ? (call.args.path ?? call.args.file_path) : undefined;
	if (typeof path === "string" && path.length > 0) return `${call.tool}: ${path}`;
	return `${call.tool} requires confirmation`;
}

// ---------------------------------------------------------------------------
// Module-level singletons: one driver + one permission bridge per server.
// Lazily built from ctx so the foreign-edit constraint (this file only) holds
// while keeping the wiring inside the mount functions the server calls once.
// ---------------------------------------------------------------------------

let driverSingleton: SessionDriver | null = null;
let permissionSingleton: PermissionBridge | null = null;

function getDriver(ctx: GactServerContext): SessionDriver {
	if (driverSingleton === null) driverSingleton = new SessionDriver(ctx);
	return driverSingleton;
}

function getPermissionBridge(ctx: GactServerContext): PermissionBridge {
	if (permissionSingleton === null) {
		const driver = getDriver(ctx);
		permissionSingleton = new PermissionBridge({
			toolRegistry: ctx.toolRegistry,
			events: ctx.events,
			activeSessionId: () => ctx.activeTurnSessionId ?? driver.liveSessionId(),
			setStatus: (sessionId, status) => {
				ctx.events.emit({
					type: "session.status_changed",
					sessionId,
					payload: { session_id: sessionId, status },
				});
			},
		});
	}
	return permissionSingleton;
}

// ---------------------------------------------------------------------------
// Route helpers
// ---------------------------------------------------------------------------

type SessionGate = { ok: true; session: SessionContract } | { ok: false; response: JsonResponse };

function requireSession(ctx: GactServerContext): SessionGate {
	if (ctx.session === null) {
		return { ok: false, response: dependencyMissing("session domain is not available", { recoverable: false }) };
	}
	return { ok: true, session: ctx.session };
}

function findMeta(session: SessionContract, id: string): SessionMeta | null {
	const current = session.current();
	if (current && current.id === id) return current;
	return session.history().find((meta) => meta.id === id) ?? null;
}

function sessionFor(driver: SessionDriver, meta: SessionMeta): Session {
	const live = driver.liveSessionId() === meta.id;
	return metaToSession(
		meta,
		driver.statusFor(meta.id),
		live ? driver.cumulativeUsage() : null,
		live ? driver.cumulativeCost() : 0,
	);
}

interface CreateSessionBody {
	readonly workspace_id?: string;
	readonly title?: string;
	readonly model?: string;
	readonly agent?: { id?: string } | string;
}

interface PostMessageBody {
	readonly text?: string;
	readonly parts?: ReadonlyArray<{ type?: string; text?: string }>;
}

function bodyText(body: PostMessageBody): string {
	if (typeof body.text === "string" && body.text.trim().length > 0) return body.text.trim();
	if (Array.isArray(body.parts)) {
		const text = body.parts
			.filter((part) => part?.type === "text" && typeof part.text === "string")
			.map((part) => part.text as string)
			.join("\n")
			.trim();
		if (text.length > 0) return text;
	}
	return "";
}

// ---------------------------------------------------------------------------
// §6.2 sessions + §6.3 messages + §7 events
// ---------------------------------------------------------------------------

export function mountSessionRoutes(ctx: GactServerContext): RouteTable {
	const driver = getDriver(ctx);
	// Force the permission bridge to register against the tool registry as soon
	// as the routes are mounted, so a permission can be parked before any GET.
	getPermissionBridge(ctx);

	return [
		// ---- §6.2 list + create -------------------------------------------
		{
			method: "GET",
			path: "/v1/sessions",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const archived = req.query.get("archived") === "true";
				const sessions = gate.session
					.history()
					.map((meta) => sessionFor(driver, meta))
					.filter((s) => s.archived === archived);
				return { status: 200, body: { sessions } };
			},
		},
		{
			method: "POST",
			path: "/v1/sessions",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const body = await req.json<CreateSessionBody>();
				const meta = gate.session.create({
					cwd: ctx.cwd,
					...(typeof body.model === "string" ? { model: body.model } : {}),
				});
				return { status: 200, body: sessionFor(driver, meta) };
			},
		},
		// ---- §7 SSE events (literal-vs-param ordering handled by the router) ----
		{
			method: "GET",
			path: "/v1/sessions/:id/events",
			sse: true,
			handler: async (req: RouteRequest): Promise<JsonResponse | null> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (gate.ok && findMeta(gate.session, id) === null && driver.liveSessionId() !== id) {
					return notFound(`unknown session: ${id}`);
				}
				const lastEventId = parseLastEventId(req);
				await ctx.events.subscribe(req.res, id, lastEventId, driver.snapshotFor(id));
				return null;
			},
		},
		// ---- §6.3 message list ---------------------------------------------
		{
			method: "GET",
			path: "/v1/sessions/:id/messages",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const meta = findMeta(gate.session, id);
				if (meta === null && driver.liveSessionId() !== id) {
					return notFound(`unknown session: ${id}`);
				}
				const includeSystem = req.query.get("include_system") === "true";
				const messages = readMessages(gate.session, id, includeSystem);
				return { status: 200, body: { messages } };
			},
		},
		// ---- §6.3 single message -------------------------------------------
		{
			method: "GET",
			path: "/v1/sessions/:id/messages/:mid",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const mid = param(req, "mid");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const messages = readMessages(gate.session, id, true);
				const message = messages.find((m) => m.id === mid);
				if (!message) return notFound(`unknown message: ${mid}`);
				return { status: 200, body: message };
			},
		},
		// ---- §6.3 POST message (drive a turn) ------------------------------
		{
			method: "POST",
			path: "/v1/sessions/:id/messages",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const liveId = driver.liveSessionId();
				if (findMeta(gate.session, id) === null && liveId !== id) {
					return notFound(`unknown session: ${id}`);
				}
				if (liveId !== null && liveId !== id) {
					return invalidRequest(`only the live session (${liveId}) accepts turns in this server`, {
						details: { live_session_id: liveId },
					});
				}
				const body = await req.json<PostMessageBody>();
				const text = bodyText(body);
				if (text.length === 0) return invalidRequest("message text or a text part is required");
				const ack = await driver.runTurn(id, text);
				return { status: 200, body: ack };
			},
		},
		// ---- §6.2 cancel ---------------------------------------------------
		{
			method: "POST",
			path: "/v1/sessions/:id/cancel",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				if (findMeta(gate.session, id) === null && driver.liveSessionId() !== id) {
					return notFound(`unknown session: ${id}`);
				}
				driver.cancel(id);
				return { status: 204, body: null };
			},
		},
		// ---- §6.2 get + delete ---------------------------------------------
		{
			method: "GET",
			path: "/v1/sessions/:id",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const meta = findMeta(gate.session, id);
				if (meta === null) return notFound(`unknown session: ${id}`);
				return { status: 200, body: sessionFor(driver, meta) };
			},
		},
		{
			method: "DELETE",
			path: "/v1/sessions/:id",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const id = param(req, "id");
				const gate = requireSession(ctx);
				if (!gate.ok) return gate.response;
				const meta = findMeta(gate.session, id);
				if (meta === null) return notFound(`unknown session: ${id}`);
				if (gate.session.current()?.id === id) {
					return invalidRequest("cannot delete the live session while it is open");
				}
				try {
					gate.session.deleteSession(id);
				} catch (err) {
					return internalError(err instanceof Error ? err.message : String(err));
				}
				return { status: 204, body: null };
			},
		},
	];
}

function parseLastEventId(req: RouteRequest): number | null {
	const header = req.headers["last-event-id"];
	const raw = Array.isArray(header) ? header[0] : header;
	const fromQuery = req.query.get("last_event_id");
	const value = raw ?? fromQuery;
	if (typeof value !== "string" || value.length === 0) return null;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Project a session's persisted turn records to GACT Messages. clio-coder
 * stores turns as `ClioTurnRecord` rows in current.jsonl via the
 * SessionContract tree; the GACT read surface renders user/assistant/tool
 * turns as flat messages. The live turn's streaming parts are not re-read
 * here (those arrive over SSE); this is the durable transcript view.
 */
function readMessages(session: SessionContract, sessionId: string, includeSystem: boolean): Message[] {
	let nodes: Array<{ id: string; at: string; kind: string }>;
	try {
		nodes = Object.values(session.tree(sessionId).nodesById).map((node) => ({
			id: node.id,
			at: node.at,
			kind: node.kind,
		}));
	} catch {
		return [];
	}
	// `at` is an ISO-8601 timestamp; lexicographic sort is chronological.
	nodes.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	const messages: Message[] = [];
	for (const node of nodes) {
		const role = roleForKind(node.kind);
		if (role === null) continue;
		if (role === "system" && !includeSystem) continue;
		messages.push({
			id: node.id,
			session_id: sessionId,
			role,
			created_at: node.at,
			updated_at: node.at,
			parts: [],
			tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
			cost_usd: 0,
			stop_reason: null,
			metadata: { kind: node.kind },
		});
	}
	return messages;
}

function roleForKind(kind: string): Message["role"] | null {
	switch (kind) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "tool_call":
		case "tool_result":
			return "tool";
		case "system":
			return "system";
		default:
			return null;
	}
}

// ---------------------------------------------------------------------------
// §6.11 permissions
// ---------------------------------------------------------------------------

export function mountPermissionRoutes(ctx: GactServerContext): RouteTable {
	const bridge = getPermissionBridge(ctx);

	return [
		{
			method: "GET",
			path: "/v1/permissions",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const sessionId = req.query.get("session_id");
				const permissions = bridge.list(sessionId);
				return { status: 200, body: { permissions } };
			},
		},
		{
			method: "GET",
			path: "/v1/permissions/:pid",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const pid = param(req, "pid");
				const record = bridge.get(pid);
				if (!record) return notFound(`unknown permission: ${pid}`);
				return { status: 200, body: record };
			},
		},
		{
			method: "POST",
			path: "/v1/permissions/:pid",
			handler: async (req: RouteRequest): Promise<JsonResponse> => {
				const body = await req.json<{ action?: string }>();
				const action = body.action;
				if (action !== "allow" && action !== "deny" && action !== "allow_session" && action !== "allow_workspace") {
					return invalidRequest("action must be one of allow|deny|allow_session|allow_workspace");
				}
				const pid = param(req, "pid");
				const resolved = bridge.resolve(pid, action);
				if (!resolved) return notFound(`unknown permission: ${pid}`);
				return { status: 204, body: null };
			},
		},
	];
}
