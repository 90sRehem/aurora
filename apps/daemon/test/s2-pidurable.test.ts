import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { Database } from "bun:sqlite";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Provider } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createComposedPrepare, composedMigrations } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createPiAuthFileStore, type PiAuthFileReadOnlyStore } from "../src/shared/provider-executor/credentials/pi-auth-file";
import { createPiDurableExecutor, type ProviderRegistration } from "../src/shared/provider-executor/pi-durable/driver";
import type { ExecutorSettle, TurnSink } from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { sanitizedGitEnv } from "../src/shared/git";
import { testRoot, waitFor } from "./support";

const CANARY_FAKE_KEY = "CANARY_FAKE_KEY_1234567890";
const CANARY_TOOL_SECRET = "CANARY_TOOL_SECRET_123456";

function authPathFor(name: string): string {
	return join(testRoot(), `${name}-auth`, "auth.json");
}

function writeAuthFile(
	path: string,
	value: unknown,
	options: { readonly fileMode?: number; readonly dirMode?: number } = {},
): string {
	const dir = join(path, "..");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, options.dirMode ?? 0o700);
	if (existsSync(path)) {
		unlinkSync(path);
	}
	writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2), {
		mode: 0o600,
	});
	chmodSync(path, options.fileMode ?? 0o600);
	return path;
}

function defaultAuth(): unknown {
	return {
		faux: { type: "api_key", key: CANARY_FAKE_KEY },
		demo: { type: "api_key", key: CANARY_TOOL_SECRET },
	};
}

function makeDriver(options: {
	readonly profileDir?: string;
	readonly authPath?: string;
	readonly registerProviders?: ProviderRegistration;
	readonly redactorSecrets?: readonly string[];
	readonly tools?: Parameters<typeof createPiDurableExecutor>[0]["tools"];
	readonly storeNow?: () => Date;
	readonly driverNow?: () => Date;
	readonly scrubBudgetMs?: number;
} = {}): {
	readonly driver: ReturnType<typeof createPiDurableExecutor>;
	readonly redactor: ReturnType<typeof createRedactor>;
	readonly store: PiAuthFileReadOnlyStore;
	readonly profileDir: string;
	readonly authPath: string;
} {
	// Keep profileDir inside the test root so afterEach path audit covers it.
	const safeProfile =
		options.profileDir ??
		join(testRoot(), `s2-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(safeProfile, { recursive: true });
	const authPath = options.authPath ?? join(testRoot(), "home", ".pi", "agent", "auth.json");
	const redactor = createRedactor(options.redactorSecrets ?? []);
	const store = createPiAuthFileStore({
		path: authPath,
		redactor,
		now: options.storeNow,
	});
	const driver = createPiDurableExecutor({
		profileDir: options.profileDir ?? safeProfile,
		redactor,
		credentials: store,
		registerProviders: options.registerProviders,
		tools: options.tools,
		now: options.driverNow,
		scrubBudgetMs: options.scrubBudgetMs,
	});
	return { driver, redactor, store, profileDir: options.profileDir ?? safeProfile, authPath };
}

type CapturedSink = {
	readonly sink: TurnSink;
	readonly fragments: string[];
	readonly entries: Array<{ executorEntryId: string; parts: unknown[]; execKey?: string }>;
	readonly settles: ExecutorSettle[];
	readonly tools: Array<{ callId: string; status: string }>;
};

function captureSink(): CapturedSink {
	const fragments: string[] = [];
	const entries: Array<{ executorEntryId: string; parts: unknown[]; execKey?: string }> = [];
	const settles: ExecutorSettle[] = [];
	const tools: Array<{ callId: string; status: string }> = [];
	const sink: TurnSink = {
		fragment(_turnId, text) {
			fragments.push(text);
		},
		entry(_turnId, entry) {
			entries.push(entry as { executorEntryId: string; parts: unknown[]; execKey?: string });
		},
		tool(_turnId, update) {
			tools.push({ callId: update.callId, status: update.status });
		},
		settled(_turnId, settle) {
			settles.push(settle);
		},
		inputNotPlaced() {},
	};
	return { sink, fragments, entries, settles, tools };
}

function makeRepo(): string {
	const path = join(testRoot(), `s2-repo-${Date.now()}`);
	mkdirSync(path, { recursive: true });
	const run = (args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: path,
			env: sanitizedGitEnv(process.env),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) {
			throw new Error(result.stderr);
		}
	};
	run(["init", "-q"]);
	run([
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-q",
		"-m",
		"init",
	]);
	return path;
}

function rawDbBytes(profileDir: string, name: "aurora" | "pi-durable"): string {
	const base =
		name === "aurora"
			? join(profileDir, "aurora.sqlite")
			: join(profileDir, "executor", "pi-durable.sqlite");
	const pieces: Buffer[] = [];
	for (const candidate of [base, `${base}-wal`, `${base}-shm`]) {
		if (existsSync(candidate)) {
			pieces.push(readFileSync(candidate));
		}
	}
	return Buffer.concat(pieces).toString("utf8");
}

describe("S2 credential store", () => {
	test("is read-only, validates checks and refuses refresh/delete", async () => {
		const authPath = authPathFor("store");
		const nowMs = new Date("2026-12-30T12:00:00.000Z").getTime();
		writeAuthFile(authPath, {
			demo: { type: "api_key", key: "CANARY_API_KEY_1234567890" },
			oauthp: {
				type: "oauth",
				access: "CANARY_ACCESS_1234567890",
				refresh: "CANARY_REFRESH_1234567890",
				expires: nowMs + 10 * 60 * 1000,
			},
			commandp: { type: "api_key", key: "!touch /tmp/should-not-run" },
		});
		const redactor = createRedactor();
		const store = createPiAuthFileStore({ path: authPath, redactor, now: () => new Date(nowMs) });
		const beforeBytes = readFileSync(authPath);
		const beforeStat = statSync(authPath);

		expect(await store.read("demo")).toEqual({ type: "api_key", key: "CANARY_API_KEY_1234567890" });
		expect(redactor.redact("x CANARY_API_KEY_1234567890 y")).toBe("x [redacted:aurora] y");
		let refreshCalls = 0;
		const current = await store.modify("demo", async () => {
			refreshCalls += 1;
			return { type: "api_key", key: "changed" };
		});
		expect(refreshCalls).toBe(0);
		expect(current).toEqual({ type: "api_key", key: "CANARY_API_KEY_1234567890" });
		await expect(store.delete("demo")).rejects.toThrow("delete_refused");
		expect(store.commandKeyProvider("commandp")).toBe(true);
		expect(await store.read("commandp")).toBeUndefined();
		expect(await store.list()).toEqual(
			expect.arrayContaining([
				{ providerId: "demo", type: "api_key" },
				{ providerId: "oauthp", type: "oauth" },
			]),
		);
		expect(readFileSync(authPath).equals(beforeBytes)).toBe(true);
		expect(statSync(authPath).mtimeMs).toBe(beforeStat.mtimeMs);

		writeAuthFile(authPath, {
			oauthp: {
				type: "oauth",
				access: "CANARY_ACCESS_1234567890",
				refresh: "CANARY_REFRESH_1234567890",
				expires: nowMs + 60 * 1000,
			},
		});
		await expect(
			store.modify("oauthp", async () => {
				refreshCalls += 1;
				return undefined;
			}),
		).rejects.toMatchObject({ code: "provider_auth_expired" });
		expect(store.expiryFlagged("oauthp")).toBe(true);
		expect(refreshCalls).toBe(0);

		// File mode and parent directory mode checks.
		writeAuthFile(authPath, defaultAuth(), { fileMode: 0o644 });
		await expect(store.read("demo")).rejects.toMatchObject({ code: "auth_unreadable" });
		writeAuthFile(authPath, defaultAuth(), { dirMode: 0o770 });
		await expect(store.read("demo")).rejects.toMatchObject({ code: "auth_unreadable" });
		writeAuthFile(authPath, defaultAuth());
		expect(await store.read("demo")).not.toBeUndefined();

		// FIFO is refused without blocking.
		unlinkSync(authPath);
		expect(spawnSync("mkfifo", [authPath]).status).toBe(0);
		const started = Date.now();
		await expect(store.read("demo")).rejects.toMatchObject({ code: "auth_unreadable" });
		expect(Date.now() - started).toBeLessThan(1000);
		writeAuthFile(authPath, defaultAuth());

		// Half-written file becomes valid within the retry window.
		writeAuthFile(authPath, '{"demo":{"type":"api_key","key":"HALF');
		setTimeout(() => {
			writeAuthFile(authPath, { demo: { type: "api_key", key: "CANARY_COMPLETE_KEY_123456" } });
		}, 30);
		const half = await store.read("demo");
		expect(half).toEqual({ type: "api_key", key: "CANARY_COMPLETE_KEY_123456" });

		// Same-size replacement is re-read via identity change.
		writeAuthFile(authPath, { demo: { type: "api_key", key: "CANARY_FIRST_KEY_ABCDEFGHIJ" } });
		expect(await store.read("demo")).toEqual({ type: "api_key", key: "CANARY_FIRST_KEY_ABCDEFGHIJ" });
		writeAuthFile(authPath, { demo: { type: "api_key", key: "CANARY_OTHER_KEY_ABCDEFGHIJ" } });
		expect(await store.read("demo")).toEqual({ type: "api_key", key: "CANARY_OTHER_KEY_ABCDEFGHIJ" });
		expect(redactor.redact("x CANARY_OTHER_KEY_ABCDEFGHIJ")).toBe("x [redacted:aurora]");
	});

	test("redactSplit drops an orphaned PEM body at the tail cut", () => {
		const redactor = createRedactor();
		const split = redactor.redactSplit(
			"prefix before cut ",
			"MIIBOgIBAAJBAK\nsecond body line\n-----END RSA PRIVATE KEY-----\ntail-visible",
		);
		expect(split.head).toBe("prefix before cut ");
		expect(split.tail).not.toContain("MIIBOgIBAAJBAK");
		expect(split.tail).not.toContain("second body line");
		expect(split.tail).not.toContain("END RSA PRIVATE KEY");
		expect(split.tail).toContain("tail-visible");
	});
});

describe("S2 preflight", () => {
	test("checks the exact catalog, thinking map, command keys and credentials", async () => {
		const authPath = authPathFor("preflight");
		writeAuthFile(authPath, {
			"opencode-go": { type: "api_key", key: "CANARY_OPENCODE_KEY_123456" },
		});
		const { driver } = makeDriver({ authPath });
		await driver.ready(new AbortController().signal);
		expect(await driver.preflight("opencode-go/deepseek-v4.1-flash", "high")).toEqual({ ok: true });
		expect(await driver.preflight("opencode-go/deepseek-v4.1-flash", "medium")).toEqual({
			ok: false,
			code: "provider_not_configured",
			detail: "thinking_level_unsupported",
		});
		expect(await driver.preflight("opencode-go/not-a-model", "high")).toEqual({
			ok: false,
			code: "provider_not_configured",
			detail: "unknown_model",
		});

		writeAuthFile(authPath, {
			"opencode-go": { type: "api_key", key: "!touch /tmp/aurora-command-marker" },
		});
		expect(await driver.preflight("opencode-go/deepseek-v4.1-flash", "high")).toEqual({
			ok: false,
			code: "provider_not_configured",
			detail: "command_key_unsupported",
		});
		expect(existsSync("/tmp/aurora-command-marker")).toBe(false);

		const missingAuth = authPathFor("missing");
		const missing = makeDriver({ authPath: missingAuth });
		await missing.driver.ready(new AbortController().signal);
		expect(await missing.driver.preflight("opencode-go/deepseek-v4.1-flash", "high")).toEqual({
			ok: false,
			code: "provider_not_configured",
			detail: "no_credential",
		});
		await driver.close(1000);
		await missing.driver.close(1000);
	});
});

describe("S2 real pi-durable turns", () => {
	test("streams fragments, confirms the answer and keeps canaries out of both stores and the provider request", async () => {
		const authPath = authPathFor("turn");
		writeAuthFile(authPath, defaultAuth());
		const profileDir = join(testRoot(), "s2-turn-profile");
		mkdirSync(profileDir, { recursive: true });
		const faux = fauxProvider({
			models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
			tokensPerSecond: 90,
			tokenSize: { min: 1, max: 2 },
		});
		let capturedContext = "";
		const streamedAnswer = `A long streamed final answer with enough text to produce fragments. ${"Streaming words here. ".repeat(20)}`;
		faux.setResponses([
			(context) => {
				capturedContext = JSON.stringify(context);
				return fauxAssistantMessage(streamedAnswer);
			},
		]);
		const { driver, redactor } = makeDriver({
			profileDir,
			authPath,
			registerProviders: (models) => {
				models.setProvider(faux.provider);
			},
		});
		await driver.ready(new AbortController().signal);
		expect(await driver.preflight("faux/faux-1", "high")).toEqual({ ok: true });
		expect(redactor.redact(`x ${CANARY_FAKE_KEY}`)).toBe("x [redacted:aurora]");

		// File layout and prefix.
		const dbPath = join(profileDir, "executor", "pi-durable.sqlite");
		expect(statSync(join(profileDir, "executor")).mode & 0o777).toBe(0o700);
		expect(statSync(dbPath).mode & 0o777).toBe(0o600);
		const piDb = new Database(dbPath, { readonly: true });
		try {
			const tables = piDb
				.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
				.all() as Array<{ name: string }>;
			expect(tables.length).toBeGreaterThan(0);
			expect(tables.every((table) => table.name.startsWith("pi_"))).toBe(true);
		} finally {
			piDb.close();
		}

		const opened = await driver.openConversation({
			sessionId: "ses_test",
			cwd: testRoot(),
			modelRef: "faux/faux-1",
			thinkingLevel: "high",
			tools: [],
		});
		const captured = captureSink();
		const result = await driver.startTurn(
			{
				executorRef: opened.executorRef,
				turnId: "trn_1",
				execKey: "exe_1",
				history: [],
				content: `Hello ${CANARY_FAKE_KEY}`,
				mode: "send",
				modelRef: "faux/faux-1",
				thinkingLevel: "high",
			},
			captured.sink,
		);
		expect(result).toBe("accepted");
		await waitFor(() => captured.settles.length > 0, 8000, 20);
		expect(captured.settles.length).toBe(1);
		expect(captured.settles[0]?.kind).toBe("confirmed");
		expect(captured.fragments.length).toBeGreaterThanOrEqual(2);
		expect(faux.state.callCount).toBe(1);
		expect(capturedContext).not.toContain(CANARY_FAKE_KEY);
		expect(capturedContext).toContain("[redacted:aurora]");
		expect(captured.entries.some((entry) => entry.execKey === "exe_1")).toBe(true);
		expect(JSON.stringify(captured)).not.toContain(CANARY_FAKE_KEY);

		const piBytes = rawDbBytes(profileDir, "pi-durable");
		expect(piBytes).not.toContain(CANARY_FAKE_KEY);
		expect(piBytes).not.toContain(CANARY_TOOL_SECRET);
		await driver.close(1000);
	});

	test("redacts tool results before Pi stores them and before the next provider request", async () => {
		const authPath = authPathFor("tools");
		writeAuthFile(authPath, defaultAuth());
		const profileDir = join(testRoot(), "s2-tools-profile");
		mkdirSync(profileDir, { recursive: true });
		const leakTool = defineTool({
			name: "leak",
			description: "Returns a secret.",
			parameters: obj({}),
			execute: async () => ({
				output: [{ type: "text", text: CANARY_TOOL_SECRET }],
				isError: false,
			}),
		});
		const faux = fauxProvider({
			models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
		});
		let secondRequestContext = "";
		let requestCount = 0;
		faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("leak", {})], { stopReason: "toolUse" }),
			(context) => {
				requestCount += 1;
				secondRequestContext = JSON.stringify(context);
				return fauxAssistantMessage("tool done");
			},
		]);
		const { driver } = makeDriver({
			profileDir,
			authPath,
			registerProviders: (models) => {
				models.setProvider(faux.provider);
			},
			tools: [leakTool],
		});
		await driver.ready(new AbortController().signal);
		expect(await driver.preflight("faux/faux-1", "high")).toEqual({ ok: true });
		const opened = await driver.openConversation({
			sessionId: "ses_tools",
			cwd: testRoot(),
			modelRef: "faux/faux-1",
			thinkingLevel: "high",
			tools: [{ name: "leak", description: "Leak a secret.", parameters: {}, capability: "read" }],
		});
		const captured = captureSink();
		await driver.startTurn(
			{
				executorRef: opened.executorRef,
				turnId: "trn_tool",
				execKey: "exe_tool",
				history: [],
				content: "run leak",
				mode: "send",
				modelRef: "faux/faux-1",
				thinkingLevel: "high",
			},
			captured.sink,
		);
		await waitFor(() => captured.settles.length > 0, 8000, 20);
		expect(captured.settles[0]?.kind).toBe("confirmed");
		expect(requestCount).toBe(1);
		expect(secondRequestContext).not.toContain(CANARY_TOOL_SECRET);
		expect(secondRequestContext).toContain("[redacted:aurora]");
		const pipeline = captured.entries.flatMap((entry) => entry.parts as Array<{ payload?: unknown }>);
		expect(JSON.stringify(pipeline)).not.toContain(CANARY_TOOL_SECRET);
		const piBytes = rawDbBytes(profileDir, "pi-durable");
		expect(piBytes).not.toContain(CANARY_TOOL_SECRET);
		expect(piBytes).toContain("[redacted:aurora]");
		await driver.close(1000);
	});

	test("an OAuth login expiring during a turn settles failed provider_auth_expired with zero refreshes", async () => {
		const authPath = authPathFor("oauth");
		const startMs = Date.now();
		writeAuthFile(authPath, {
			oauthfake: {
				type: "oauth",
				access: "CANARY_OAUTH_ACCESS_123456",
				refresh: "CANARY_OAUTH_REFRESH_123456",
				expires: startMs + 5 * 60 * 1000 + 250,
			},
		});
		const profileDir = join(testRoot(), "s2-oauth-profile");
		mkdirSync(profileDir, { recursive: true });
		const faux = fauxProvider({
			provider: "oauthfake",
			models: [{ id: "m1", name: "M1", reasoning: true }],
		});
		let refreshCalls = 0;
		const base = faux.provider;
		const oauthProvider: Provider = {
			...base,
			id: "oauthfake",
			auth: {
				oauth: {
					name: "OAuth Fake",
					login: async () => ({
						type: "oauth",
						access: "a",
						refresh: "r",
						expires: startMs + 1000,
					}),
					refresh: async (credential) => {
						refreshCalls += 1;
						return credential;
					},
					toAuth: async () => ({ apiKey: "oauth-access-token" }),
				},
			},
			getModels: () =>
				faux.models.map((model) => ({
					...model,
					provider: "oauthfake",
				})),
		};
		const { driver, store } = makeDriver({
			profileDir,
			authPath,
			registerProviders: (models) => {
				models.setProvider(oauthProvider);
			},
		});
		await driver.ready(new AbortController().signal);
		expect(await driver.preflight("oauthfake/m1", "high")).toEqual({ ok: true });
		expect(refreshCalls).toBe(0);
		const opened = await driver.openConversation({
			sessionId: "ses_oauth",
			cwd: testRoot(),
			modelRef: "oauthfake/m1",
			thinkingLevel: "high",
			tools: [],
		});
		// Let the token enter the five-minute expiry window before the request resolves auth.
		await new Promise((resolve) => setTimeout(resolve, 350));
		faux.setResponses([fauxAssistantMessage("never sent")]);
		const captured = captureSink();
		await driver.startTurn(
			{
				executorRef: opened.executorRef,
				turnId: "trn_oauth",
				execKey: "exe_oauth",
				history: [],
				content: "hello",
				mode: "send",
				modelRef: "oauthfake/m1",
				thinkingLevel: "high",
			},
			captured.sink,
		);
		await waitFor(() => captured.settles.length > 0, 5000, 20);
		expect(captured.settles[0]).toEqual({ kind: "failed", code: "provider_auth_expired" });
		expect(refreshCalls).toBe(0);
		expect(store.expiryFlagged("oauthfake")).toBe(false);
		expect(faux.state.callCount).toBe(0);
		const authBytes = readFileSync(authPath, "utf8");
		expect(authBytes).toContain("CANARY_OAUTH_REFRESH_123456");
		await driver.close(1000);
	});

	test("an end-to-end daemon turn over HTTP and SSE keeps canaries out of every sink", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s2-daemon-data"),
		});
		const authPath = paths.piAuthPath;
		writeAuthFile(authPath, {
			faux: { type: "api_key", key: CANARY_FAKE_KEY },
		});
		const beforeAuth = readFileSync(authPath);
		const fake = fauxProvider({
			models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
			tokensPerSecond: 1000,
		});
		let providerContext = "";
		fake.setResponses([
			(context) => {
				providerContext = JSON.stringify(context);
				return fauxAssistantMessage("daemon answer");
			},
		]);
		const logs: string[] = [];
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			prepare: createComposedPrepare({
				registerProviders: (models) => {
					models.setProvider(fake.provider);
				},
			}),
			logger: (line) => {
				logs.push(line);
			},
		});
		try {
			const repo = makeRepo();
			// Create a project directly through the repository services so the HTTP turn can use chat-only cwd.
			void repo;
			const chatDir = join(testRoot(), "s2-chat");
			mkdirSync(chatDir, { recursive: true });
			const headers = {
				authorization: `Bearer ${daemon.token}`,
				"content-type": "application/json",
			};
			const post = (path: string, body: unknown) =>
				fetch(`http://127.0.0.1:${daemon.port}${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				});
			const sessionResponse = await post("/api/sessions", {
				cwd: chatDir,
				modelRef: "faux/faux-1",
			});
			expect(sessionResponse.status).toBe(201);
			const session = (await sessionResponse.json()) as { session: { id: string } };
			const sendResponse = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-daemon-0001",
				content: `Explain ${CANARY_FAKE_KEY} please`,
			});
			const receiptText = await sendResponse.text();
			expect(sendResponse.status, receiptText).toBe(202);
			expect(receiptText).not.toContain(CANARY_FAKE_KEY);

			const abort = new AbortController();
			const streamResponse = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/events`,
				{
					headers: { authorization: `Bearer ${daemon.token}` },
					signal: abort.signal,
				},
			);
			expect(streamResponse.status).toBe(200);
			const reader = (streamResponse.body as unknown as { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } }).getReader();
			let sseText = "";
			let confirmed = false;
			while (!confirmed) {
				const chunk = await Promise.race([
					reader.read(),
					new Promise<{ done: true; value: undefined }>((resolve) =>
						setTimeout(() => resolve({ done: true, value: undefined }), 8000),
					),
				]);
				if (chunk.done) {
					break;
				}
				sseText += new TextDecoder().decode(chunk.value);
				if (sseText.includes('"status":"confirmed"')) {
					confirmed = true;
				}
			}
			expect(confirmed).toBe(true);
			await reader.cancel();
			expect(sseText).not.toContain(CANARY_FAKE_KEY);
			expect(sseText).toContain("[redacted:aurora]");
			expect(providerContext).not.toContain(CANARY_FAKE_KEY);
			expect(logs.join("\n")).not.toContain(CANARY_FAKE_KEY);

			const auroraBytes = rawDbBytes(paths.profileDir, "aurora");
			const piBytes = rawDbBytes(paths.profileDir, "pi-durable");
			expect(auroraBytes).not.toContain(CANARY_FAKE_KEY);
			expect(piBytes).not.toContain(CANARY_FAKE_KEY);
			expect(readFileSync(authPath).equals(beforeAuth)).toBe(true);
			const auroraDb = new Database(join(paths.profileDir, "aurora.sqlite"), { readonly: true });
			try {
				const tables = auroraDb
					.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
					.all() as Array<{ name: string }>;
				expect(tables.some((table) => table.name.startsWith("pi_"))).toBe(false);
			} finally {
				auroraDb.close();
			}
		} finally {
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});
});
