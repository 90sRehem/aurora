import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { acquireProfileLock } from "../src/app/discovery";
import { AppError } from "../src/shared/errors";
import {
	createAdmissionGate,
	createRequestHandler,
	type RouteDefinition,
} from "../src/shared/http";
import { daemonRoot, parseRawHttp, rawHttp, testRoot, waitFor } from "./support";

const TOKEN = "test-token-value";

function unitRoutes(): { routes: RouteDefinition[]; hits: string[] } {
	const hits: string[] = [];
	const routes: RouteDefinition[] = [
		{
			method: "GET",
			path: "/api/health",
			auth: false,
			mutating: false,
			handler: () => Response.json({ ok: true }),
		},
		{
			method: "POST",
			path: "/api/x",
			bodySchema: {
				safeParse(input: unknown) {
					if (typeof input !== "object" || input === null || Array.isArray(input)) {
						return {
							success: false as const,
							error: { issues: [{ path: [], message: "Expected object" }] },
						};
					}
					const record = input as Record<string, unknown>;
					const keys = Object.keys(record).filter((key) => key !== "name");
					if (keys.length > 0) {
						return {
							success: false as const,
							error: {
								issues: [
									{
										code: "unrecognized_keys",
										path: [],
										keys,
										message: `Unrecognized key: ${keys.join(", ")}`,
									},
								],
							},
						};
					}
					if (typeof record.name !== "string") {
						return {
							success: false as const,
							error: { issues: [{ path: ["name"], message: "Expected string" }] },
						};
					}
					return { success: true as const, data: { name: record.name } };
				},
			},
			handler: ({ body }) => {
				hits.push("x");
				return Response.json({ received: body });
			},
		},
		{
			method: "DELETE",
			path: "/api/thing",
			handler: () => Response.json({ deleted: true }),
		},
		{
			method: "GET",
			path: "/api/boom",
			handler: () => {
				throw new AppError("boom", `bad\u0001 ${"x".repeat(400)}`, 418);
			},
		},
	];
	return { routes, hits };
}

function unitHandler(options?: {
	closed?: boolean;
	allowedOrigins?: string[];
}): (request: Request) => Promise<Response> {
	const { routes } = unitRoutes();
	const gate = createAdmissionGate();
	if (options?.closed === true) {
		gate.close();
	}
	return createRequestHandler({
		guard: {
			allowedHosts: ["127.0.0.1:1234", "localhost:1234"],
			allowedOrigins: options?.allowedOrigins ?? [],
		},
		gate,
		token: TOKEN,
		routes,
	});
}

function makeRequest(
	path: string,
	options: {
		method?: string;
		host?: string;
		origin?: string;
		auth?: string | string[] | null;
		contentType?: string | null;
		body?: string;
	} = {},
): Request {
	const headers = new Headers();
	headers.set("Host", options.host ?? "127.0.0.1:1234");
	if (options.origin !== undefined) {
		headers.set("Origin", options.origin);
	}
	if (options.auth === undefined) {
		headers.set("Authorization", `Bearer ${TOKEN}`);
	} else if (Array.isArray(options.auth)) {
		for (const value of options.auth) {
			headers.append("Authorization", value);
		}
	} else if (options.auth !== null) {
		headers.set("Authorization", options.auth);
	}
	if (options.contentType !== undefined && options.contentType !== null) {
		headers.set("Content-Type", options.contentType);
	}
	return new Request(`http://127.0.0.1:1234${path}`, {
		method: options.method ?? "GET",
		headers,
		body: options.body,
	});
}

describe("http pipeline precedence", () => {
	const cases: Array<{
		name: string;
		request: Request;
		options?: { closed?: boolean; allowedOrigins?: string[] };
		status: number;
		error?: string;
	}> = [
		{
			name: "foreign Host wins over missing bearer and wrong content type",
			request: makeRequest("/api/x", {
				method: "POST",
				host: "evil.example",
				auth: null,
				contentType: "text/plain",
				body: "x",
			}),
			status: 403,
			error: "forbidden_origin",
		},
		{
			name: "Origin outside allowlist is forbidden before auth",
			request: makeRequest("/api/x", {
				method: "POST",
				origin: "http://evil.example",
				auth: null,
			}),
			status: 403,
			error: "forbidden_origin",
		},
		{
			name: "unknown route with no bearer is 404",
			request: makeRequest("/api/unknown", { auth: null }),
			status: 404,
			error: "not_found",
		},
		{
			name: "missing bearer is 401 before content type",
			request: makeRequest("/api/x", {
				method: "POST",
				auth: null,
				contentType: "text/plain",
				body: "x",
			}),
			status: 401,
			error: "unauthorized",
		},
		{
			name: "wrong bearer is 401",
			request: makeRequest("/api/x", {
				method: "POST",
				auth: "Bearer wrong",
				contentType: "application/json",
				body: '{"name":"a"}',
			}),
			status: 401,
			error: "unauthorized",
		},
		{
			name: "duplicate Authorization headers never match",
			request: makeRequest("/api/x", {
				method: "POST",
				auth: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`],
				contentType: "application/json",
				body: '{"name":"a"}',
			}),
			status: 401,
			error: "unauthorized",
		},
		{
			name: "closed gate with no bearer is 401",
			request: makeRequest("/api/x", {
				method: "POST",
				auth: null,
				contentType: "application/json",
				body: "{}",
			}),
			options: { closed: true },
			status: 401,
			error: "unauthorized",
		},
		{
			name: "closed gate answers 503 before content type check",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "text/plain",
				body: "x",
			}),
			options: { closed: true },
			status: 503,
			error: "daemon_stopping",
		},
		{
			name: "wrong content type is 415",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "text/plain",
				body: "x",
			}),
			status: 415,
			error: "unsupported_media_type",
		},
		{
			name: "415 wins over oversized body",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "text/plain",
				body: "x".repeat(70000),
			}),
			status: 415,
			error: "unsupported_media_type",
		},
		{
			name: "JSON content type accepts charset utf-8",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json; charset=utf-8",
				body: '{"name":"a"}',
			}),
			status: 200,
		},
		{
			name: "malformed JSON is 400 invalid_json",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json",
				body: "{not json",
			}),
			status: 400,
			error: "invalid_json",
		},
		{
			name: "oversized body is 413 with envelope",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json",
				body: `{"name":"${"a".repeat(70000)}"}`,
			}),
			status: 413,
			error: "payload_too_large",
		},
		{
			name: "413 wins over malformed JSON",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json",
				body: "x".repeat(70000),
			}),
			status: 413,
			error: "payload_too_large",
		},
		{
			name: "unknown schema key reports key path",
			request: makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json",
				body: '{"name":"a","extra":1}',
			}),
			status: 400,
			error: "invalid_request",
		},
		{
			name: "bodyless DELETE passes without content type",
			request: makeRequest("/api/thing", { method: "DELETE" }),
			status: 200,
		},
		{
			name: "injected allowed origin passes",
			request: makeRequest("/api/health", {
				origin: "http://allowed.test",
				auth: null,
			}),
			options: { allowedOrigins: ["http://allowed.test"] },
			status: 200,
		},
	];

	for (const row of cases) {
		test(row.name, async () => {
			const handler = unitHandler(row.options);
			const response = await handler(row.request);
			expect(response.status).toBe(row.status);
			if (row.error !== undefined) {
				const body = (await response.json()) as { error: string; message: string };
				expect(body.error).toBe(row.error);
				expect(body.message.length).toBeLessThanOrEqual(300);
			}
		});
	}

	test("unknown schema key issue path is built from Zod path plus keys", async () => {
		const handler = unitHandler();
		const response = await handler(
			makeRequest("/api/x", {
				method: "POST",
				contentType: "application/json",
				body: '{"name":"a","extra":1}',
			}),
		);
		const body = (await response.json()) as {
			issues: Array<{ path: string; message: string }>;
		};
		expect(body.issues[0]?.path).toBe("extra");
	});

	test("error envelope strips control characters and caps message length", async () => {
		const handler = unitHandler();
		const response = await handler(makeRequest("/api/boom", { auth: `Bearer ${TOKEN}` }));
		expect(response.status).toBe(418);
		const body = (await response.json()) as { error: string; message: string };
		expect(body.error).toBe("boom");
		expect(body.message.length).toBeLessThanOrEqual(300);
		for (const character of body.message) {
			const code = character.codePointAt(0) ?? 0;
			expect(code <= 0x1f || (code >= 0x7f && code <= 0x9f)).toBe(false);
		}
	});
});

describe("admission gate", () => {
	test("tickets and probes count as active runs and drain waits for release", async () => {
		const gate = createAdmissionGate();
		gate.registerProbe("activeSessions", () => 2);
		gate.registerProbe("pendingApprovals", () => 1);
		expect(gate.activeRuns()).toBe(3);
		const ticket = gate.admit();
		expect(ticket).not.toBeNull();
		expect(gate.activeRuns()).toBe(4);
		let drained = false;
		const wait = gate.waitForTickets(Date.now() + 1000).then((value) => {
			drained = true;
			return value;
		});
		expect(drained).toBe(false);
		ticket?.release();
		expect(await wait).toBe(true);
		expect(gate.activeTickets()).toBe(0);

		const held = gate.admit();
		const timedOut = await gate.waitForTickets(Date.now() + 20);
		expect(timedOut).toBe(false);
		held?.release();

		gate.close();
		expect(gate.isOpen()).toBe(false);
		expect(gate.admit()).toBeNull();
	});

	test("a probe can be removed", () => {
		const gate = createAdmissionGate();
		const remove = gate.registerProbe("activeSessions", () => 4);
		expect(gate.probeValue("activeSessions")).toBe(4);
		remove();
		expect(gate.probeValue("activeSessions")).toBe(0);
	});
});

async function withDaemon(
	options: {
		drainTimeoutMs?: number;
		childKillGraceMs?: number;
		logger?: (line: string) => void;
		allowedOrigins?: string[];
	} = {},
	run: (daemon: DaemonHandle) => Promise<void>,
): Promise<void> {
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), "data"),
	});
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		drainTimeoutMs: options.drainTimeoutMs,
		childKillGraceMs: options.childKillGraceMs,
		logger: options.logger,
		allowedOrigins: options.allowedOrigins,
	});
	try {
		await run(daemon);
	} finally {
		if (!daemon.stopping) {
			daemon.requestStop(true);
		}
		await daemon.whenStopped;
	}
}

describe("daemon http surface", () => {
	test("health returns the protocol fields and requires no bearer", async () => {
		await withDaemon({}, async (daemon) => {
			const response = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as Record<string, unknown>;
			expect(body).toMatchObject({
				status: "ok",
				protocolVersion: 2,
				instanceId: daemon.instanceId,
				pid: process.pid,
				activeSessions: 0,
				pendingApprovals: 0,
			});
			expect(typeof body.uptimeMs).toBe("number");
		});
	});

	test("health counts come from registered probes", async () => {
		await withDaemon({}, async (daemon) => {
			daemon.registerProbe("activeSessions", () => 2);
			daemon.registerProbe("pendingApprovals", () => 1);
			const body = (await (
				await fetch(`http://127.0.0.1:${daemon.port}/api/health`)
			).json()) as { activeSessions: number; pendingApprovals: number };
			expect(body.activeSessions).toBe(2);
			expect(body.pendingApprovals).toBe(1);
		});
	});

	test("every route except health requires the current bearer token", async () => {
		await withDaemon({}, async (daemon) => {
			const noAuth = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(noAuth.status).toBe(401);
			expect(((await noAuth.json()) as { error: string }).error).toBe("unauthorized");

			const wrong = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: "Bearer previous-token",
					"content-type": "application/json",
				},
				body: "{}",
			});
			expect(wrong.status).toBe(401);
		});
	});

	test("a second serve rotates the token", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "data-rot"),
		});
		const first = startDaemon({ paths, port: 0, installSignalHandlers: false });
		const firstToken = first.token;
		first.requestStop(true);
		await first.whenStopped;

		const second = startDaemon({ paths, port: 0, installSignalHandlers: false });
		try {
			expect(second.token).not.toBe(firstToken);
			const body = JSON.stringify({ force: false });
			const rejected = await fetch(`http://127.0.0.1:${second.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${firstToken}`,
					"content-type": "application/json",
				},
				body,
			});
			expect(rejected.status).toBe(401);
		} finally {
			second.requestStop(true);
			await second.whenStopped;
		}
	});

	test("Host and Origin guard returns 403 before anything else", async () => {
		await withDaemon({}, async (daemon) => {
			const raw = await rawHttp(
				daemon.port,
				"GET /api/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
			);
			expect(parseRawHttp(raw).status).toBe(403);
			expect(parseRawHttp(raw).body).toContain("forbidden_origin");

			const origin = await rawHttp(
				daemon.port,
				`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nOrigin: http://evil.example\r\nConnection: close\r\n\r\n`,
			);
			expect(parseRawHttp(origin).status).toBe(403);
		});
	});

	test("an injected Origin allowlist admits only its entry", async () => {
		await withDaemon({ allowedOrigins: ["http://allowed.test"] }, async (daemon) => {
			const allowed = await rawHttp(
				daemon.port,
				`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nOrigin: http://allowed.test\r\nConnection: close\r\n\r\n`,
			);
			expect(parseRawHttp(allowed).status).toBe(200);
			const other = await rawHttp(
				daemon.port,
				`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nOrigin: http://other.test\r\nConnection: close\r\n\r\n`,
			);
			expect(parseRawHttp(other).status).toBe(403);
		});
	});

	test("duplicate Authorization headers are rejected when merged by Bun", async () => {
		await withDaemon({}, async (daemon) => {
			const raw = await rawHttp(
				daemon.port,
				`POST /api/daemon/stop HTTP/1.1\r\nHost: 127.0.0.1:${daemon.port}\r\nAuthorization: Bearer ${daemon.token}\r\nAuthorization: Bearer ${daemon.token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
			);
			expect(parseRawHttp(raw).status).toBe(401);
		});
	});

	test("stop refuses with 409 active_work while probes are active and keeps the gate open", async () => {
		await withDaemon({}, async (daemon) => {
			daemon.registerProbe("activeSessions", () => 2);
			daemon.registerProbe("pendingApprovals", () => 1);
			const response = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ force: false }),
			});
			expect(response.status).toBe(409);
			const body = (await response.json()) as {
				error: string;
				activeRuns: number;
				message: string;
			};
			expect(body.error).toBe("active_work");
			expect(body.activeRuns).toBe(3);
			expect(daemon.admission.isOpen()).toBe(true);
			expect(daemon.stopping).toBe(false);
		});
	});

	test("accepted stop closes the gate, drains tickets, calls hooks and removes its discovery", async () => {
		const hookDeadlines: number[] = [];
		await withDaemon({ drainTimeoutMs: 500 }, async (daemon) => {
			daemon.admission.registerProbe("activeSessions", () => 0);
			daemon.registerShutdownHook((deadline) => {
				hookDeadlines.push(deadline);
			});
			const ticket = daemon.admission.admit();
			expect(ticket).not.toBeNull();
			const response = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ force: false }),
			});
			expect(response.status).toBe(409);
			const forced = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ force: true }),
			});
			expect(forced.status).toBe(200);
			expect(daemon.admission.isOpen()).toBe(false);
			const body = (await forced.json()) as { stopping: boolean; activeRuns: number };
			expect(body.stopping).toBe(true);
			expect(body.activeRuns).toBe(1);
			setTimeout(() => ticket?.release(), 60);
			await daemon.whenStopped;
			expect(hookDeadlines.length).toBe(1);
			expect(hookDeadlines[0]).toBeGreaterThan(Date.now() - 5000);
			expect(inspectDiscovery(daemon.profileDir)).toBeNull();
			const lock = acquireProfileLock(daemon.profileDir);
			expect(lock).not.toBeNull();
			lock?.release();
		});
	});

	test("drain timeout is logged and teardown still finishes", async () => {
		const lines: string[] = [];
		await withDaemon({ drainTimeoutMs: 40, logger: (line) => lines.push(line) }, async (daemon) => {
			const ticket = daemon.admission.admit();
			expect(ticket).not.toBeNull();
			const started = Date.now();
			daemon.requestStop(true);
			await daemon.whenStopped;
			expect(Date.now() - started).toBeLessThan(1000);
			expect(lines.some((line) => line.includes("drain_timeout"))).toBe(true);
			ticket?.release();
		});
	});

	test("a supervised child ignoring SIGTERM is killed after the 2000 ms grace", async () => {
		await withDaemon({}, async (daemon) => {
			const marker = join(testRoot(), "child-ready");
			const child = spawn(
				process.execPath,
				[join(daemonRoot, "test/fixtures/s1-ignore-sigterm.ts"), marker],
				{ stdio: "ignore" },
			);
			daemon.superviseChild(child);
			await waitFor(() => readFileSyncSafe(marker) === "ready", 5000, 10);
			const started = Date.now();
			daemon.requestStop(true);
			await daemon.whenStopped;
			const elapsed = Date.now() - started;
			expect(elapsed).toBeGreaterThanOrEqual(1900);
			expect(elapsed).toBeLessThan(4000);
			expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
		});
	});

	test("shutdown removes discovery only when the record carries its own instanceId", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "data-foreign"),
		});
		const daemon = startDaemon({ paths, port: 0, installSignalHandlers: false });
		const discoveryPath = join(daemon.profileDir, "daemon.json");
		const foreign = {
			instanceId: "another-instance",
			pid: 424242,
			port: 1,
			protocolVersion: 1,
			token: "another-token",
			startedAt: new Date().toISOString(),
		};
		writeFileSync(discoveryPath, JSON.stringify(foreign), { mode: 0o600 });
		daemon.requestStop(true);
		await daemon.whenStopped;
		const remaining = JSON.parse(readFileSync(discoveryPath, "utf8")) as {
			instanceId: string;
		};
		expect(remaining.instanceId).toBe("another-instance");
		const lock = acquireProfileLock(daemon.profileDir);
		expect(lock).not.toBeNull();
		lock?.release();
		rmSync(discoveryPath, { force: true });
	});

	test("a known path with an unrouted method is 404 and bodies obey the http limits", async () => {
		await withDaemon({}, async (daemon) => {
			const wrongMethod = await fetch(`http://127.0.0.1:${daemon.port}/api/health`, {
				method: "POST",
				body: "x",
			});
			expect(wrongMethod.status).toBe(404);

			const badType = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "text/plain",
				},
				body: "x",
			});
			expect(badType.status).toBe(415);

			const malformed = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: "{broken",
			});
			expect(malformed.status).toBe(400);
			expect(((await malformed.json()) as { error: string }).error).toBe("invalid_json");

			const oversized = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: `{"force":"${"a".repeat(70000)}"}`,
			});
			expect(oversized.status).toBe(413);
			const envelope = (await oversized.json()) as { error: string; message: string };
			expect(envelope.error).toBe("payload_too_large");
			expect(envelope.message.length).toBeLessThanOrEqual(300);
		});
	});

	test("binds loopback only even when AURORA_HOST asks for all interfaces", async () => {
		const previousHost = process.env.AURORA_HOST;
		process.env.AURORA_HOST = "0.0.0.0";
		try {
			await withDaemon({}, async (daemon) => {
				expect(daemon.hostname).toBe("127.0.0.1");
				const health = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
				expect(health.status).toBe(200);
				let nonLoopback: string | null = null;
				for (const addresses of Object.values(networkInterfaces())) {
					for (const address of addresses ?? []) {
						const isV4 = address.family === "IPv4";
						if (isV4 && !address.internal) {
							nonLoopback = address.address;
						}
					}
				}
				if (nonLoopback !== null) {
					let refused = false;
					try {
						await fetch(`http://${nonLoopback}:${daemon.port}/api/health`, {
							signal: AbortSignal.timeout(500),
						});
					} catch {
						refused = true;
					}
					expect(refused).toBe(true);
				}
			});
		} finally {
			if (previousHost === undefined) {
				delete process.env.AURORA_HOST;
			} else {
				process.env.AURORA_HOST = previousHost;
			}
		}
	});

	test("published discovery is a 0600 regular file with the profile fields", async () => {
		await withDaemon({}, async (daemon) => {
			const discoveryPath = join(daemon.profileDir, "daemon.json");
			const record = JSON.parse(readFileSync(discoveryPath, "utf8")) as Record<string, unknown>;
			expect(record.instanceId).toBe(daemon.instanceId);
			expect(record.pid).toBe(process.pid);
			expect(record.port).toBe(daemon.port);
			expect(record.protocolVersion).toBe(2);
			expect(record.token).toBe(daemon.token);
			const mode = statSync(discoveryPath).mode & 0o777;
			expect(mode & 0o077).toBe(0);
		});
	});
});

function inspectDiscovery(profileDir: string): unknown {
	const path = join(profileDir, "daemon.json");
	try {
		return JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return null;
	}
}

function readFileSyncSafe(path: string): string {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return "";
	}
}
