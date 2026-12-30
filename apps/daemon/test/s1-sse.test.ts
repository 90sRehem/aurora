import { describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { createRedactor } from "../src/shared/redaction";
import { createSseHub } from "../src/shared/sse";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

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

	test("overflows when a single queued event exceeds the frame cap", async () => {
		const hub = createSseHub({ redactor: createRedactor(), maxFrameBytes: 128 });
		const key = "session:ses_frame_cap";
		const channel = hub.acquire(key);
		channel.enqueuePublished({ event: "entry", data: { text: "x".repeat(300) }, rev: 1 });
		const response = channel.createResponse();
		const reader = (response.body as unknown as { getReader(): ReaderLike }).getReader();
		const text = await readText(reader);
		expect(text).toContain('"code":"stream_overflow"');
		expect(hub.streamCount).toBe(0);
		await reader.cancel();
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

	test("overflow plus drain and double close release a stream slot exactly once", async () => {
		const hub = createSseHub({
			redactor: createRedactor(),
			maxStreams: 4,
			maxPerKey: 4,
			maxEvents: 2,
		});
		const healthyA = hub.acquire("session:a");
		const healthyB = hub.acquire("session:b");
		const slow = hub.acquire("session:slow");
		const unsubscribe = hub.subscribe("session:slow", (event) => {
			slow.enqueuePublished(event);
		});
		slow.setUnsubscribe(unsubscribe);
		for (let index = 0; index < 4; index += 1) {
			slow.enqueuePublished({ event: "entry", data: { seq: index }, rev: index + 1 });
		}
		expect(hub.streamCount).toBe(2);
		const response = slow.createResponse();
		const reader = (response.body as unknown as { getReader(): ReaderLike }).getReader();
		const text = await readText(reader);
		expect(text).toContain('"code":"stream_overflow"');
		await readWithTimeout(reader.read());
		await reader.cancel();
		slow.cancel();
		slow.close();
		expect(hub.streamCount).toBe(2);
		const third = hub.acquire("session:c");
		const fourth = hub.acquire("session:d");
		expect(hub.streamCount).toBe(4);
		expect(() => hub.acquire("session:e")).toThrow("Too many event streams");
		third.cancel();
		third.cancel();
		third.close();
		expect(hub.streamCount).toBe(3);
		healthyA.cancel();
		healthyB.cancel();
		fourth.cancel();
		expect(hub.streamCount).toBe(0);
	});

	test("a slow raw TCP consumer hits the byte cap and overflow closes its stream", async () => {
		const hub = createSseHub({
			redactor: createRedactor(),
			maxEvents: 1000,
			maxBytes: 1024 * 1024,
			heartbeatMs: 0,
		});
		const key = "session:ses_slow_tcp";
		const channel = hub.acquire(key);
		const unsubscribe = hub.subscribe(key, (event) => {
			channel.enqueuePublished(event);
		});
		channel.setUnsubscribe(unsubscribe);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				return channel.createResponse();
			},
		});
		const socket = connect({ host: "127.0.0.1", port: server.port as number }, () => {
			socket.write("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
		});
		socket.on("error", () => {});
		try {
			await sleep(50);
			const before = process.memoryUsage().rss;
			const payload = "x".repeat(2000);
			for (let index = 0; index < 5000; index += 1) {
				hub.publish(key, {
					event: "entry",
					data: { seq: index, text: payload },
					rev: index + 1,
				});
			}
			await sleep(100);
			expect(hub.streamCount).toBe(0);
			const growth = process.memoryUsage().rss - before;
			expect(growth).toBeLessThan(16 * 1024 * 1024);
		} finally {
			socket.destroy();
			server.stop(true);
			hub.closeAll();
		}
	});
});
