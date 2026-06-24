/**
 * §7 SSE event bus: a per-session 256-event ring buffer, a process-global
 * monotonic event id, subscriber fan-out, Last-Event-ID replay, the §7.2
 * `event:`/`id:`/`data:` frame writer, and a 15s heartbeat.
 *
 * On subscribe the bus writes `server.connected`, then a `session.snapshot`,
 * then replays the ring tail newer than Last-Event-ID (each marked
 * `replay:true`), then streams live events. Events with `sessionId === ""`
 * are broadcast to every subscriber.
 */

import type { ServerResponse } from "node:http";

const RING_CAPACITY = 256;
const HEARTBEAT_MS = 15_000;

/** A bus event before id/timestamp assignment. */
export interface GactEvent {
	/** Event type, e.g. "message.part.delta". */
	readonly type: string;
	/** "" = global/broadcast (fans out to all subscribers). */
	readonly sessionId: string;
	readonly payload: Record<string, unknown>;
}

/** A bus event after the bus stamps it with a global id + occurred_at. */
export interface EmittedEvent extends GactEvent {
	readonly id: number;
	readonly occurredAt: string;
}

export interface SessionSnapshot {
	readonly status: string;
	readonly updatedAt: string;
	readonly serverVersion: string;
}

export interface GactEventBus {
	/** Assign id + occurred_at, append to the session ring, fan out live. */
	emit(event: GactEvent): EmittedEvent;
	/**
	 * Hijack `res` for SSE. Writes `server.connected` + `session.snapshot`,
	 * replays the ring tail with id > lastEventId (marked `replay:true`), then
	 * streams live events + a 15s heartbeat. Resolves when the client
	 * disconnects.
	 */
	subscribe(
		res: ServerResponse,
		sessionId: string,
		lastEventId: number | null,
		snapshot: SessionSnapshot,
	): Promise<void>;
	/** Drop every subscriber and stop heartbeats. Called on server shutdown. */
	close(): void;
}

interface Subscriber {
	readonly sessionId: string;
	readonly res: ServerResponse;
}

/** §7.2 wire frame. `replay` adds `"replay":true` to the envelope body. */
function formatFrame(event: EmittedEvent, replay: boolean): string {
	const envelope: Record<string, unknown> = {
		type: event.type,
		occurred_at: event.occurredAt,
		payload: event.payload,
	};
	if (replay) envelope.replay = true;
	return `event: ${event.type}\nid: ${event.id}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

function ringTailAfter(ring: ReadonlyArray<EmittedEvent>, lastEventId: number | null): EmittedEvent[] {
	if (lastEventId === null) return [];
	return ring.filter((event) => event.id > lastEventId);
}

class EventBus implements GactEventBus {
	private nextId = 1;
	private readonly rings = new Map<string, EmittedEvent[]>();
	private readonly subscribers = new Set<Subscriber>();
	private heartbeat: ReturnType<typeof setInterval> | null = null;
	private closed = false;

	emit(event: GactEvent): EmittedEvent {
		const emitted: EmittedEvent = {
			...event,
			id: this.nextId++,
			occurredAt: new Date().toISOString(),
		};
		// Session-scoped events join their ring; broadcast ("") events are not
		// buffered (they are stateless server signals: connected/heartbeat).
		if (emitted.sessionId !== "") this.appendToRing(emitted);
		const frame = formatFrame(emitted, false);
		for (const sub of this.subscribers) {
			if (emitted.sessionId === "" || sub.sessionId === emitted.sessionId) {
				this.write(sub, frame);
			}
		}
		return emitted;
	}

	async subscribe(
		res: ServerResponse,
		sessionId: string,
		lastEventId: number | null,
		snapshot: SessionSnapshot,
	): Promise<void> {
		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});
		// A flushHeaders nudges proxies/clients to start reading immediately.
		res.flushHeaders?.();

		const sub: Subscriber = { sessionId, res };

		// 1. server.connected (broadcast-style, but written only to this stream).
		this.writeStateless(res, "server.connected", { server_version: snapshot.serverVersion });
		// 2. session.snapshot so the client reconciles state on connect.
		this.writeStateless(res, "session.snapshot", {
			session_id: sessionId,
			status: snapshot.status,
			updated_at: snapshot.updatedAt,
			authoritative: true,
		});
		// 3. Replay ring tail newer than Last-Event-ID.
		const ring = this.rings.get(sessionId) ?? [];
		for (const event of ringTailAfter(ring, lastEventId)) {
			this.write(sub, formatFrame(event, true));
		}

		this.subscribers.add(sub);
		this.ensureHeartbeat();

		await new Promise<void>((resolve) => {
			const cleanup = (): void => {
				this.subscribers.delete(sub);
				this.maybeStopHeartbeat();
				resolve();
			};
			res.on("close", cleanup);
			res.on("error", cleanup);
		});
	}

	close(): void {
		this.closed = true;
		this.maybeStopHeartbeat();
		for (const sub of this.subscribers) {
			try {
				sub.res.end();
			} catch {
				// best-effort teardown
			}
		}
		this.subscribers.clear();
	}

	private appendToRing(event: EmittedEvent): void {
		let ring = this.rings.get(event.sessionId);
		if (!ring) {
			ring = [];
			this.rings.set(event.sessionId, ring);
		}
		ring.push(event);
		if (ring.length > RING_CAPACITY) ring.splice(0, ring.length - RING_CAPACITY);
	}

	/** Writes a server-signal frame (connected/heartbeat/snapshot) with a fresh id. */
	private writeStateless(res: ServerResponse, type: string, payload: Record<string, unknown>): void {
		const emitted: EmittedEvent = {
			type,
			sessionId: "",
			payload,
			id: this.nextId++,
			occurredAt: new Date().toISOString(),
		};
		this.writeRaw(res, formatFrame(emitted, false));
	}

	private write(sub: Subscriber, frame: string): void {
		this.writeRaw(sub.res, frame);
	}

	private writeRaw(res: ServerResponse, frame: string): void {
		if (this.closed) return;
		try {
			res.write(frame);
		} catch {
			// A dead socket is cleaned up by its own close/error listener.
		}
	}

	private ensureHeartbeat(): void {
		if (this.heartbeat !== null || this.closed) return;
		this.heartbeat = setInterval(() => {
			for (const sub of this.subscribers) {
				this.writeStateless(sub.res, "server.heartbeat", {});
			}
		}, HEARTBEAT_MS);
		// Do not keep the process alive solely for the heartbeat timer.
		this.heartbeat.unref?.();
	}

	private maybeStopHeartbeat(): void {
		if (this.heartbeat !== null && this.subscribers.size === 0) {
			clearInterval(this.heartbeat);
			this.heartbeat = null;
		}
	}
}

export function createEventBus(): GactEventBus {
	return new EventBus();
}
