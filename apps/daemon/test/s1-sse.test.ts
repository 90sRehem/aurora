import { describe, expect, test } from "bun:test";
import { createRedactor } from "../src/shared/redaction";
import { createSseHub } from "../src/shared/sse";

function readWithTimeout<T>(promise: Promise<T>, timeoutMs = 1000): Promise<T> {
	return Promise.race([
		promise,
		new Promise<T>((_resolve, reject) => {
			setTimeout(() => reject(new Error("timed out")), timeoutMs);
		}),
	]);
}

type ReaderLike = {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): Promise<void>;
};

async function readText(reader: ReaderLike): Promise<string> {
	const result = await readWithTimeout(reader.read());
	return result.done ? "" : new TextDecoder().decode(result.value);
}

describe("S1 SSE hub limits and demand", () => {
	test("enforces 8 streams per session and 64 aggregate", () => {
		const hub = createSseHub({ redactor: createRedactor() });
		const key = "session:ses_one";
		const channels = Array.from({ length: 8 }, () => hub.acquire(key));
		expect(() => hub.acquire(key)).toThrow("Too many event streams");
		channels[0]?.cancel();
		const replacement = hub.acquire(key);
		replacement.cancel();
		for (let index = 1; index < channels.length; index += 1) {
			channels[index]?.cancel();
		}
		const all: Array<ReturnType<typeof hub.acquire>> = [];
		for (let keyIndex = 0; keyIndex < 8; keyIndex += 1) {
			for (let index = 0; index < 8; index += 1) {
				all.push(hub.acquire(`session:ses_${keyIndex}`));
			}
		}
		expect(hub.streamCount).toBe(64);
		expect(() => hub.acquire("session:ses_overflow")).toThrow("Too many event streams");
		for (const channel of all) {
			channel.cancel();
		}
		expect(hub.streamCount).toBe(0);
	});

	test("coalesces queued fragments to the newest per turn", async () => {
		const hub = createSseHub({ redactor: createRedactor() });
		const key = "session:ses_frag";
		const channel = hub.acquire(key);
		channel.enqueuePublished({
			event: "fragment",
			data: { turnId: "trn_1", text: "old" },
			rev: 1,
		});
		channel.enqueuePublished({
			event: "entry",
			data: { seq: 1 },
			rev: 2,
		});
		channel.enqueuePublished({
			event: "fragment",
			data: { turnId: "trn_1", text: "new" },
			rev: 3,
		});
		const response = channel.createResponse();
		const reader = (response.body as unknown as { getReader(): ReaderLike }).getReader();
		const first = await readText(reader);
		const second = await readText(reader);
		expect(first).toContain('"seq":1');
		expect(second).toContain('"text":"new"');
		expect(second).toContain('"rev":3');
		await reader.cancel();
	});

	test("overflow sends stream_overflow and unsubscribes only that stream", async () => {
		const hub = createSseHub({ redactor: createRedactor(), maxEvents: 2 });
		const key = "session:ses_overflow";
		let received = 0;
		const unsubscribe = hub.subscribe(key, () => {
			received += 1;
		});
		const channel = hub.acquire(key);
		channel.setUnsubscribe(unsubscribe);
		const response = channel.createResponse();
		for (let index = 0; index < 4; index += 1) {
			channel.enqueuePublished({
				event: "entry",
				data: { seq: index + 1 },
				rev: index + 1,
			});
		}
		const reader = (response.body as unknown as { getReader(): ReaderLike }).getReader();
		const text = await readText(reader);
		expect(text).toContain('"code":"stream_overflow"');
		expect(hub.subscriberCount(key)).toBe(0);
		const done = await readWithTimeout(reader.read());
		expect(done.done).toBe(true);
		// A second stream on the same key still works.
		const other = hub.acquire(key);
		expect(hub.streamCount).toBe(1);
		other.cancel();
		expect(hub.streamCount).toBe(0);
		void received;
	});

	test("emits keepalive comments on an idle stream", async () => {
		const hub = createSseHub({ redactor: createRedactor(), heartbeatMs: 20 });
		const channel = hub.acquire("session:ses_keepalive");
		const response = channel.createResponse();
		const reader = (response.body as unknown as { getReader(): ReaderLike }).getReader();
		const text = await readText(reader);
		expect(text).toContain(": keepalive");
		await reader.cancel();
		expect(hub.streamCount).toBe(0);
	});

	test("unsubscribes a cancelled stream", async () => {
		const hub = createSseHub({ redactor: createRedactor() });
		const key = "session:ses_cancel";
		const channel = hub.acquire(key);
		const unsubscribe = hub.subscribe(key, (event) => {
			channel.enqueuePublished(event);
		});
		channel.setUnsubscribe(unsubscribe);
		const response = channel.createResponse();
		await response.body?.cancel();
		expect(hub.subscriberCount(key)).toBe(0);
		expect(hub.streamCount).toBe(0);
	});
});
