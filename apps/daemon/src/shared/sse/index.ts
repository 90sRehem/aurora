import { AppError } from "../errors";
import type { Redactor } from "../redaction";

export type SseFrame = {
	readonly text: string;
	readonly event: string;
	readonly bytes: number;
	readonly rev?: number;
	readonly fragmentTurnId?: string;
	readonly exemptFrameCap?: boolean;
	readonly replay?: boolean;
};

export type SseInitialSource = {
	next(): SseFrame | null;
};

export type SsePublishedEvent = {
	readonly event: string;
	readonly data: unknown;
	readonly rev?: number;
};

export const SSE_HEADERS: Readonly<Record<string, string>> = {
	"content-type": "text/event-stream",
	"cache-control": "no-store",
	"x-accel-buffering": "no",
};

function frameSize(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

export function rawSseFrame(
	text: string,
	event: string,
	meta: {
		readonly rev?: number;
		readonly fragmentTurnId?: string;
		readonly exemptFrameCap?: boolean;
		readonly replay?: boolean;
	} = {},
): SseFrame {
	return {
		text,
		event,
		bytes: frameSize(text),
		rev: meta.rev,
		fragmentTurnId: meta.fragmentTurnId,
		exemptFrameCap: meta.exemptFrameCap,
		replay: meta.replay,
	};
}

export function jsonSseFrame(
	redactor: Redactor,
	event: string,
	data: unknown,
	meta: {
		readonly rev?: number;
		readonly fragmentTurnId?: string;
		readonly exemptFrameCap?: boolean;
		readonly replay?: boolean;
	} = {},
): SseFrame {
	const json = JSON.stringify(redactor.redactValue(data));
	const replayLine = meta.replay === true ? "x-replay: 1\n" : "";
	const text = `${replayLine}event: ${event}\ndata: ${json}\n\n`;
	return rawSseFrame(text, event, meta);
}

export function sseFrameForPublished(
	redactor: Redactor,
	published: SsePublishedEvent,
): SseFrame {
	let data: unknown = published.data;
	if (published.rev !== undefined) {
		data =
			published.data !== null &&
			typeof published.data === "object" &&
			!Array.isArray(published.data)
				? { ...(published.data as Record<string, unknown>), rev: published.rev }
				: { data: published.data, rev: published.rev };
	}
	const fragmentTurnId =
		published.event === "fragment" &&
		typeof data === "object" &&
		data !== null &&
		typeof (data as { turnId?: unknown }).turnId === "string"
			? (data as { turnId: string }).turnId
			: undefined;
	return jsonSseFrame(redactor, published.event, data, {
		rev: published.rev,
		fragmentTurnId,
	});
}

export type SseHubOptions = {
	readonly redactor: Redactor;
	readonly heartbeatMs?: number;
	readonly maxStreams?: number;
	readonly maxPerKey?: number;
	readonly maxEvents?: number;
	readonly maxBytes?: number;
	readonly maxFrameBytes?: number;
};

const DEFAULT_MAX_STREAMS = 64;
const DEFAULT_MAX_PER_KEY = 8;
const DEFAULT_MAX_EVENTS = 1000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_MAX_FRAME_BYTES = 512 * 1024;
const DEFAULT_HEARTBEAT_MS = 5000;

type ChannelOptions = {
	readonly hub: SseHub;
	readonly key: string;
	readonly redactor: Redactor;
	readonly heartbeatMs: number;
	readonly maxEvents: number;
	readonly maxBytes: number;
	readonly maxFrameBytes: number;
};

type Subscription = {
	readonly unsubscribe: () => void;
};

export class SseChannel {
	readonly #options: ChannelOptions;
	readonly #queue: SseFrame[] = [];
	#queueBytes = 0;
	#initialSource: SseInitialSource | null = null;
	#initialDone = false;
	#closed = false;
	#closingAfterDrain = false;
	#overflowed = false;
	#unsubscribe: (() => void) | null = null;
	#timer: ReturnType<typeof setInterval> | null = null;
	#waiters: Array<() => void> = [];
	#keepaliveQueued = false;
	#lastRev = 0;
	#started = false;
	#controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

	constructor(options: ChannelOptions) {
		this.#options = options;
	}

	setInitialSource(source: SseInitialSource): void {
		this.#initialSource = source;
	}

	setLastRev(rev: number): void {
		this.#lastRev = Math.max(this.#lastRev, rev);
	}

	setUnsubscribe(unsubscribe: () => void): void {
		this.#unsubscribe = unsubscribe;
	}

	enqueuePublished(published: SsePublishedEvent): void {
		if (this.#closed || this.#overflowed) {
			return;
		}
		if (published.rev !== undefined) {
			this.#lastRev = Math.max(this.#lastRev, published.rev);
		}
		const frame = sseFrameForPublished(this.#options.redactor, published);
		this.enqueueFrame(frame);
	}

	enqueueFrame(frame: SseFrame): void {
		if (this.#closed || this.#overflowed) {
			return;
		}
		if (frame.bytes > this.#options.maxFrameBytes) {
			this.#triggerOverflow();
			return;
		}
		if (frame.fragmentTurnId !== undefined) {
			for (let index = this.#queue.length - 1; index >= 0; index -= 1) {
				const existing = this.#queue[index];
				if (
					existing !== undefined &&
					existing.event === "fragment" &&
					existing.fragmentTurnId === frame.fragmentTurnId
				) {
					this.#queue.splice(index, 1);
					this.#queueBytes -= existing.bytes;
				}
			}
		}
		if (
			this.#queue.length + 1 > this.#options.maxEvents ||
			this.#queueBytes + frame.bytes > this.#options.maxBytes
		) {
			this.#triggerOverflow();
			return;
		}
		this.#queue.push(frame);
		this.#queueBytes += frame.bytes;
		this.#notify();
	}

	#notify(): void {
		const waiters = this.#waiters.splice(0);
		for (const resolve of waiters) {
			resolve();
		}
	}

	#triggerOverflow(): void {
		if (this.#overflowed || this.#closed) {
			return;
		}
		this.#overflowed = true;
		this.#closingAfterDrain = true;
		this.#initialSource = null;
		this.#initialDone = true;
		this.#queue.length = 0;
		this.#queueBytes = 0;
		this.#keepaliveQueued = false;
		const errorFrame = jsonSseFrame(
			this.#options.redactor,
			"error",
			{ turnId: null, code: "stream_overflow", rev: this.#lastRev },
			{ rev: this.#lastRev },
		);
		this.#stopHeartbeat();
		if (this.#unsubscribe !== null) {
			this.#unsubscribe();
			this.#unsubscribe = null;
		}
		this.#options.hub.release(this.#options.key, this);
		const controller = this.#controllerRef;
		if (controller !== null) {
			try {
				controller.enqueue(Buffer.from(errorFrame.text, "utf8"));
				controller.close();
			} catch {
				// The stream was already cancelled or closed by the consumer.
			}
			this.#cleanup();
		} else {
			this.#closingAfterDrain = true;
			this.#queue.push(errorFrame);
			this.#queueBytes += errorFrame.bytes;
		}
		this.#notify();
	}

	#stopHeartbeat(): void {
		if (this.#timer !== null) {
			clearInterval(this.#timer);
			this.#timer = null;
		}
	}

	#scheduleHeartbeat(): void {
		if (this.#timer !== null || this.#options.heartbeatMs <= 0) {
			return;
		}
		this.#timer = setInterval(() => {
			if (this.#closed) {
				return;
			}
			if (this.#keepaliveQueued) {
				return;
			}
			const frame = rawSseFrame(": keepalive\n\n", "keepalive");
			if (this.#queue.length + 1 > this.#options.maxEvents || this.#queueBytes + frame.bytes > this.#options.maxBytes) {
				this.#triggerOverflow();
				return;
			}
			this.#queue.push(frame);
			this.#queueBytes += frame.bytes;
			this.#keepaliveQueued = true;
			this.#notify();
		}, this.#options.heartbeatMs);
	}

	#takeFrame(): SseFrame | null {
		if (!this.#initialDone && this.#initialSource !== null) {
			const frame = this.#initialSource.next();
			if (frame !== null) {
				if (!frame.exemptFrameCap && frame.bytes > this.#options.maxFrameBytes) {
					this.#triggerOverflow();
					return null;
				}
				return frame;
			}
			this.#initialDone = true;
			this.#initialSource = null;
		}
		const frame = this.#queue.shift();
		if (frame === undefined) {
			return null;
		}
		this.#queueBytes -= frame.bytes;
		if (frame.event === "keepalive") {
			this.#keepaliveQueued = false;
		}
		return frame;
	}

	#cleanup(): void {
		if (this.#closed) {
			return;
		}
		this.#closed = true;
		this.#stopHeartbeat();
		if (this.#unsubscribe !== null) {
			this.#unsubscribe();
			this.#unsubscribe = null;
		}
		this.#queue.length = 0;
		this.#queueBytes = 0;
		this.#options.hub.release(this.#options.key, this);
		this.#notify();
	}

	cancel(): void {
		this.#cleanup();
	}

	close(): void {
		if (this.#closed) {
			return;
		}
		this.#cleanup();
		try {
			this.#controllerRef?.close();
		} catch {
			// The consumer already closed or cancelled the stream.
		}
	}

	createResponse(requestSignal?: AbortSignal): Response {
		if (!this.#started) {
			this.#started = true;
			this.#scheduleHeartbeat();
		}
		const stream = new ReadableStream<Uint8Array>(
			{
				start: (controller) => {
					this.#controllerRef = controller;
				},
				pull: async (controller) => {
					this.#controllerRef = controller;
					for (;;) {
						const frame = this.#takeFrame();
						if (frame !== null) {
							controller.enqueue(Buffer.from(frame.text, "utf8"));
							if (
								this.#closingAfterDrain &&
								!this.#hasPendingFrames()
							) {
								controller.close();
								this.#cleanup();
							}
							return;
						}
						if (this.#closingAfterDrain || this.#closed) {
							controller.close();
							this.#cleanup();
							return;
						}
						await new Promise<void>((resolve) => {
							this.#waiters.push(resolve);
						});
						if (this.#closed) {
							try {
								controller.close();
							} catch {
								// The consumer already closed or cancelled the stream.
							}
							return;
						}
					}
				},
				cancel: () => {
					this.#cleanup();
				},
			},
			new ByteLengthQueuingStrategy({ highWaterMark: 65536 }),
		);
		if (requestSignal !== undefined) {
			if (requestSignal.aborted) {
				this.cancel();
			} else {
				requestSignal.addEventListener(
					"abort",
					() => {
						this.cancel();
					},
					{ once: true },
				);
			}
		}
		return new Response(stream, { status: 200, headers: SSE_HEADERS });
	}

	#hasPendingFrames(): boolean {
		if (!this.#initialDone && this.#initialSource !== null) {
			return true;
		}
		return this.#queue.length > 0;
	}
}

export class SseHub {
	readonly #options: Required<SseHubOptions>;
	readonly #subscribers = new Map<string, Set<(event: SsePublishedEvent) => void>>();
	readonly #perKey = new Map<string, number>();
	readonly #channels = new Set<SseChannel>();
	#total = 0;

	constructor(options: SseHubOptions) {
		this.#options = {
			redactor: options.redactor,
			heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
			maxStreams: options.maxStreams ?? DEFAULT_MAX_STREAMS,
			maxPerKey: options.maxPerKey ?? DEFAULT_MAX_PER_KEY,
			maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS,
			maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
			maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
		};
	}

	subscribe(key: string, listener: (event: SsePublishedEvent) => void): () => void {
		const existing = this.#subscribers.get(key) ?? new Set();
		existing.add(listener);
		this.#subscribers.set(key, existing);
		return () => {
			const current = this.#subscribers.get(key);
			if (current === undefined) {
				return;
			}
			current.delete(listener);
			if (current.size === 0) {
				this.#subscribers.delete(key);
			}
		};
	}

	publish(key: string, event: SsePublishedEvent): void {
		const subscribers = this.#subscribers.get(key);
		if (subscribers === undefined) {
			return;
		}
		for (const subscriber of Array.from(subscribers)) {
			subscriber(event);
		}
	}

	acquire(key: string): SseChannel {
		const current = this.#perKey.get(key) ?? 0;
		if (this.#total >= this.#options.maxStreams || current >= this.#options.maxPerKey) {
			throw new AppError("stream_limit", "Too many event streams are open.", 503);
		}
		this.#total += 1;
		this.#perKey.set(key, current + 1);
		const channel = new SseChannel({
			hub: this,
			key,
			redactor: this.#options.redactor,
			heartbeatMs: this.#options.heartbeatMs,
			maxEvents: this.#options.maxEvents,
			maxBytes: this.#options.maxBytes,
			maxFrameBytes: this.#options.maxFrameBytes,
		});
		this.#channels.add(channel);
		return channel;
	}

	release(key: string, channel?: SseChannel): void {
		if (channel !== undefined && !this.#channels.delete(channel)) {
			return;
		}
		this.#total = Math.max(0, this.#total - 1);
		const current = this.#perKey.get(key) ?? 0;
		if (current <= 1) {
			this.#perKey.delete(key);
		} else {
			this.#perKey.set(key, current - 1);
		}
	}

	closeAll(): void {
		for (const channel of Array.from(this.#channels)) {
			channel.close();
		}
	}

	get streamCount(): number {
		return this.#total;
	}

	get streamCountForKey(): number {
		return this.#perKey.get("") ?? 0;
	}

	subscriberCount(key: string): number {
		return this.#subscribers.get(key)?.size ?? 0;
	}
}

export function createSseHub(options: SseHubOptions): SseHub {
	return new SseHub(options);
}

export function createSseHubOptions(
	redactor: Redactor,
	overrides: Partial<SseHubOptions> = {},
): SseHubOptions {
	return { redactor, ...overrides };
}

export function createSubscriptionChannel(
	hub: SseHub,
	key: string,
): { channel: SseChannel; subscription: Subscription } {
	const channel = hub.acquire(key);
	const unsubscribe = hub.subscribe(key, (event) => {
		channel.enqueuePublished(event);
	});
	channel.setUnsubscribe(unsubscribe);
	return { channel, subscription: { unsubscribe } };
}
