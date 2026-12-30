import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createAdmissionGate } from "../src/shared/http";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { createPiSessionService, type PiSessionService } from "../src/features/pi-session";
import { createRegisterProject } from "../src/features/register-project";
import type {
	ProviderExecutor,
	StartTurnInput,
	ToolGateDecision,
	ToolGateDelivery,
	ToolGateReference,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor, type Redactor } from "../src/shared/redaction";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, readStoreVersion, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function runGit(args: readonly string[], cwd: string): void {
	const result = spawnSync("git", [...args], {
		cwd,
		env: sanitizedGitEnv(process.env),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(result.stderr);
	}
}

let repoCounter = 0;

function makeRepo(name = "repo"): string {
	const path = join(testRoot(), `${name}-${(repoCounter += 1)}`);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q"], path);
	runGit(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-q",
			"-m",
			"init",
		],
		path,
	);
	return realpathSync(path);
}

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	preflightResult: Awaited<ReturnType<ProviderExecutor["preflight"]>> = { ok: true };
	readonly startInputs: StartTurnInput[] = [];
	readonly sinks: TurnSink[] = [];
	readonly aborted: string[] = [];
	readonly forkCalls: Array<{ executorRef: string; atExecutorEntryRef: string }> = [];
	openCount = 0;
	closeCalls = 0;
	preflightCalls = 0;
	startTurnResult: "accepted" | "idle" = "accepted";
	nextExecutorRef = "conv_1";

	generation(): string {
		return "scripted:1";
	}

	modelInfo(modelRef: string) {
		if (modelRef === "") return null;
		return {
			ref: modelRef,
			name: modelRef,
			provider: modelRef.split("/")[0] ?? modelRef,
			contextWindow: 200000,
			reasoning: true,
			thinkingLevels: ["low", "medium", "high"] as const,
			available: true,
		};
	}

	listModels() {
		return [];
	}

	async ready(): Promise<void> {}

	async preflight(): Promise<Awaited<ReturnType<ProviderExecutor["preflight"]>>> {
		this.preflightCalls += 1;
		return this.preflightResult;
	}

	async openConversation(): Promise<{ executorRef: string }> {
		this.openCount += 1;
		return { executorRef: this.nextExecutorRef };
	}

	async startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle"> {
		this.startInputs.push(input);
		this.sinks.push(sink);
		return this.startTurnResult;
	}

	async abort(executorRef: string): Promise<void> {
		this.aborted.push(executorRef);
	}

	async resolveToolGate(
		_gate: ToolGateReference,
		_decision: ToolGateDecision,
	): Promise<ToolGateDelivery> {
		return "delivered";
	}

	async fork(input: {
		executorRef: string;
		atExecutorEntryRef: string;
	}): Promise<{ executorRef: string }> {
		this.forkCalls.push(input);
		return { executorRef: "conv_fork" };
	}

	async reconcile() {
		return [];
	}

	async close(): Promise<void> {
		this.closeCalls += 1;
	}
}

function openWorld(): {
	readonly store: Store;
	readonly service: PiSessionService;
	readonly executor: ScriptedExecutor;
	readonly redactor: Redactor;
	readonly projectId: string;
	readonly repo: string;
	readonly logs: string[];
	readonly profileDir: string;
} {
	const profileDir = join(testRoot(), `s1-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s1" });
	const redactor = createRedactor(["CANARY_SECRET_VALUE_123", "test-bearer-secret-token"]);
	const logs: string[] = [];
	const authority = createAuthority({
		store,
		logger: (line) => {
			logs.push(line);
		},
	});
	const projectRepository = createProjectRepository();
	const projectService = createRegisterProject({ store, authority });
	const repo = makeRepo();
	const project = projectService.register({ name: "s1-project", rootPath: repo });
	const executor = new ScriptedExecutor();
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: redactor,
		logger: (line) => {
			logs.push(line);
		},
	});
	return { store, service, executor, redactor, projectId: project.id, repo, logs, profileDir };
}

type ParsedSse = { readonly event: string; readonly data: string; readonly json: unknown };

type SseBodyLike = {
	getReader(): {
		read(): Promise<{ done: boolean; value?: Uint8Array }>;
		cancel(reason?: unknown): Promise<void>;
	};
};

class SseReader {
	readonly #reader: ReturnType<SseBodyLike["getReader"]>;
	#buffer = "";
	#closed = false;

	constructor(body: SseBodyLike) {
		this.#reader = body.getReader();
	}

	async next(timeoutMs = 3000): Promise<ParsedSse> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const separator = this.#buffer.indexOf("\n\n");
			if (separator !== -1) {
				const block = this.#buffer.slice(0, separator);
				this.#buffer = this.#buffer.slice(separator + 2);
				const parsed = parseSseBlock(block);
				if (parsed !== null) {
					return parsed;
				}
				continue;
			}
			if (this.#closed) {
				throw new Error("stream closed");
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) {
				throw new Error("timed out waiting for SSE frame");
			}
			const result = await Promise.race([
				this.#reader.read(),
				new Promise<{ done: true; value: undefined }>((resolve) =>
					setTimeout(() => resolve({ done: true, value: undefined }), remaining),
				),
			]);
			if (result.done) {
				this.#closed = true;
				throw new Error("stream ended");
			}
			this.#buffer += new TextDecoder().decode(result.value);
		}
	}

	async cancel(): Promise<void> {
		await this.#reader.cancel();
	}
}

function parseSseBlock(block: string): ParsedSse | null {
	let event = "message";
	const dataLines: string[] = [];
	for (const line of block.split("\n")) {
		if (line.startsWith(":") || line === "") {
			continue;
		}
		if (line.startsWith("event:")) {
			event = line.slice("event:".length).trim();
		} else if (line.startsWith("data:")) {
			dataLines.push(line.slice("data:".length).trimStart());
		}
	}
	if (event === "message" && dataLines.length === 0) {
		return null;
	}
	const data = dataLines.join("\n");
	let json: unknown = null;
	try {
		json = JSON.parse(data);
	} catch {
		json = null;
	}
	return { event, data, json };
}

async function sendAndStart(
	world: ReturnType<typeof openWorld>,
	sessionId: string,
	content = "Hello world",
	requestId = "req-message-0001",
): Promise<{ receipt: Record<string, unknown>; start: StartTurnInput; sink: TurnSink }> {
	const result = await world.service.sendMessage(sessionId, { requestId, content });
	expect(result.status).toBe(202);
	await waitFor(() => world.executor.startInputs.length > 0);
	return {
		receipt: result.receipt as unknown as Record<string, unknown>,
		start: world.executor.startInputs[world.executor.startInputs.length - 1] as StartTurnInput,
		sink: world.executor.sinks[world.executor.sinks.length - 1] as TurnSink,
	};
}

describe("S1 probes", () => {
	test("a non-blocking probe is counted in health but never blocks stop", () => {
		const gate = createAdmissionGate();
		gate.registerProbe("pendingApprovals", () => 3, { blocksStop: false });
		expect(gate.probeValue("pendingApprovals")).toBe(3);
		expect(gate.activeRuns()).toBe(0);
		gate.close();
	});
});

describe("S1 sessions and messages over HTTP", () => {
	test("creates a session with defaults, subdirectory cwd, chat-only cwd and refusals", async () => {
		const paths = resolveAuroraPaths({ ...process.env, AURORA_DATA_DIR: join(testRoot(), "s1-data") });
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			prepare: composedPrepare,
		});
		try {
			const repo = makeRepo("http-repo");
			mkdirSync(join(repo, "sub"), { recursive: true });
			const headers = {
				authorization: `Bearer ${daemon.token}`,
				"content-type": "application/json",
			};
			const postJson = (path: string, body: unknown) =>
				fetch(`http://127.0.0.1:${daemon.port}${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				});
			const projectResponse = await postJson("/api/projects", {
				name: "s1-http",
				rootPath: repo,
			});
			expect(projectResponse.status).toBe(201);
			const project = (await projectResponse.json()) as { project: { id: string } };

			const empty = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			expect(empty.status).toBe(200);
			expect(await empty.json()).toEqual({ sessions: [] });

			const created = await postJson("/api/sessions", { projectId: project.project.id });
			expect(created.status).toBe(201);
			const body = (await created.json()) as { session: Record<string, unknown> };
			expect(body.session).toMatchObject({
				projectId: project.project.id,
				cwd: realpathSync(repo),
				title: "",
				modelRef: "opencode-go/deepseek-v4.1-flash",
				thinkingLevel: "high",
				permissionMode: "ask",
				status: "open",
				executorState: "ready",
				forkedFromSessionId: null,
				forkedAtSeq: null,
				headSeq: 0,
				activeTurnId: null,
				closedAt: null,
			});
			expect(String(body.session.id).startsWith("ses_")).toBe(true);

			const sub = await postJson("/api/sessions", {
				projectId: project.project.id,
				cwd: join(repo, "sub"),
			});
			expect(sub.status).toBe(201);
			expect(((await sub.json()) as { session: { cwd: string } }).session.cwd).toBe(
				realpathSync(join(repo, "sub")),
			);

			const outside = join(testRoot(), "outside-session-dir");
			mkdirSync(outside, { recursive: true });
			const outsideResponse = await postJson("/api/sessions", {
				projectId: project.project.id,
				cwd: outside,
			});
			expect(outsideResponse.status).toBe(400);
			expect(await outsideResponse.json()).toMatchObject({ error: "invalid_session_cwd" });

			const chatOnlyDir = join(testRoot(), "chat-only-dir");
			mkdirSync(chatOnlyDir, { recursive: true });
			const chatOnly = await postJson("/api/sessions", { cwd: chatOnlyDir });
			expect(chatOnly.status).toBe(201);
			expect(((await chatOnly.json()) as { session: { projectId: null } }).session.projectId).toBeNull();

			const relative = await postJson("/api/sessions", { cwd: "relative/x" });
			expect(relative.status).toBe(400);
			const relativeText = await relative.text();
			expect(relativeText).not.toContain("relative/x");

			const missing = await postJson("/api/sessions", { cwd: join(testRoot(), "missing-dir") });
			expect(missing.status).toBe(400);

			const withPermission = await postJson("/api/sessions", {
				projectId: project.project.id,
				permissionMode: "auto",
			});
			expect(withPermission.status).toBe(400);
			expect(await withPermission.json()).toMatchObject({ error: "invalid_request" });

			const unknownProject = await postJson("/api/sessions", { projectId: "prj_missing" });
			expect(unknownProject.status).toBe(404);
			expect(await unknownProject.json()).toMatchObject({ error: "project_not_found" });

			const malformedModel = await postJson("/api/sessions", {
				projectId: project.project.id,
				modelRef: "bad model",
			});
			expect(malformedModel.status).toBe(400);
			expect(await malformedModel.json()).toMatchObject({ error: "invalid_request" });

			const list = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			const listed = (await list.json()) as { sessions: Array<{ id: string }> };
			expect(listed.sessions.length).toBe(3);

			const badQuery = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${String(body.session.id)}/events?token=x`,
				{ headers: { authorization: `Bearer ${daemon.token}` } },
			);
			expect(badQuery.status).toBe(400);
			expect(await badQuery.json()).toMatchObject({ error: "invalid_query" });
			const missingStream = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/ses_missing/events`,
				{ headers: { authorization: `Bearer ${daemon.token}` } },
			);
			expect(missingStream.status).toBe(404);
			expect(await missingStream.json()).toMatchObject({ error: "session_not_found" });
		} finally {
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});

	test("refuses a send without a configured provider, stores a refused turn, and replays it", async () => {
		const paths = resolveAuroraPaths({ ...process.env, AURORA_DATA_DIR: join(testRoot(), "s1-data-2") });
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			prepare: composedPrepare,
		});
		try {
			const repo = makeRepo("http-refuse");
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
			const project = (await (
				await post("/api/projects", { name: "refuse", rootPath: repo })
			).json()) as { project: { id: string } };
			const session = (await (
				await post("/api/sessions", { projectId: project.project.id })
			).json()) as { session: { id: string } };

			const missingRequestId = await post(`/api/sessions/${session.session.id}/messages`, {
				content: "hello",
			});
			expect(missingRequestId.status).toBe(400);
			const missingBody = (await missingRequestId.json()) as {
				issues: Array<{ path: string }>;
			};
			expect(missingBody.issues[0]?.path).toBe("requestId");

			const response = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-refused-0001",
				content: "hello",
			});
			expect(response.status).toBe(409);
			const receipt = (await response.json()) as Record<string, unknown>;
			expect(receipt).toMatchObject({
				requestId: "req-refused-0001",
				acceptedStatus: "refused",
				currentStatus: "refused",
				error: { code: "provider_not_configured", detail: expect.stringMatching(/no_credential|executor_unavailable/) },
			});

			const replay = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-refused-0001",
				content: "hello",
			});
			expect(replay.status).toBe(409);
			expect(await replay.json()).toEqual(receipt);
			const conflict = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-refused-0001",
				content: "different",
			});
			expect(conflict.status).toBe(409);
			expect(await conflict.json()).toMatchObject({ error: "request_id_conflict" });

			const turns = daemon.store.sqlite
				.query("SELECT status, provider_calls, error_reason FROM session_turn;")
				.all() as Array<{ status: string; provider_calls: number; error_reason: string }>;
			expect(turns).toEqual([
				{ status: "refused", provider_calls: 0, error_reason: "provider_not_configured" },
			]);
			const entries = daemon.store.sqlite
				.query("SELECT seq, role, kind, payload_json FROM session_entry ORDER BY seq;")
				.all() as Array<{ seq: number; role: string; kind: string; payload_json: string }>;
			expect(entries.map((entry) => [entry.seq, entry.role, entry.kind])).toEqual([
				[1, "user", "message"],
				[2, "system", "notice"],
			]);
			expect(entries[1]?.payload_json).toMatch(/no_credential|executor_unavailable/);

			const unknown = await post("/api/sessions/ses_missing/messages", {
				requestId: "req-missing-0001",
				content: "hi",
			});
			expect(unknown.status).toBe(404);
			const empty = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-empty-00001",
				content: "",
			});
			expect(empty.status).toBe(400);
			const wrongMode = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-mode-00001",
				content: "hi",
				mode: "steer",
			});
			expect(wrongMode.status).toBe(400);
			const extraKey = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-extra-0001",
				content: "hi",
				origin: "operator",
			});
			expect(extraKey.status).toBe(400);
		} finally {
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});
});

describe("S1 recording, redaction and stream replay", () => {
	test("records entries idempotently, streams fragments with hold-back, and confirms a turn", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			const events: Array<{ event: string; data: Record<string, unknown> }> = [];
			const unsubscribe = world.service.hub.subscribe(`session:${session.id}`, (event) => {
				events.push({ event: event.event, data: event.data as Record<string, unknown> });
			});
			const { receipt, start, sink } = await sendAndStart(
				world,
				session.id,
				`First line CANARY_SECRET_VALUE_123\nsecond line`,
				"req-confirm-0001",
			);
			expect(receipt.acceptedStatus).toBe("running");
			expect(receipt.currentStatus).toBe("running");
			expect(start.execKey).toMatch(/^exe_/);
			expect(start.content).toContain("[redacted:aurora]");
			expect(world.executor.openCount).toBe(1);

			sink.fragment(start.turnId, "prefix CANARY_SEC");
			expect(events.at(-1)?.event).toBe("fragment");
			expect(events.at(-1)?.data.text).toBe("prefix ");
			sink.fragment(start.turnId, "prefix CANARY_SECRET_VALUE_123 done");
			expect(events.at(-1)?.data.text).toBe("prefix [redacted:aurora] done");

			const entry = {
				executorEntryId: "pi_1",
				parts: [
					{ role: "assistant" as const, kind: "message" as const, payload: { text: "answer CANARY_SECRET_VALUE_123" } },
					{ role: "assistant" as const, kind: "tool_call" as const, payload: { callId: "c1", tool: "read", argsPreview: "a" } },
					{ role: "tool" as const, kind: "tool_result" as const, payload: { callId: "c1", isError: false, outputPreview: "ok", truncated: false } },
				],
			};
			sink.entry(start.turnId, entry);
			sink.entry(start.turnId, entry);
			const rows = unitOfWork(world.store, (_tx) => {
				return world.store.sqlite
					.query("SELECT seq, role, kind, executor_ref, payload_json FROM session_entry ORDER BY seq;")
					.all() as Array<{ seq: number; role: string; kind: string; executor_ref: string | null; payload_json: string }>;
			});
			expect(rows.filter((row) => row.executor_ref !== null).map((row) => row.executor_ref)).toEqual([
				"pi_1:0",
				"pi_1:1",
				"pi_1:2",
			]);
			expect(rows.find((row) => row.executor_ref === "pi_1:0")?.payload_json).toContain(
				"[redacted:aurora]",
			);
			expect(JSON.stringify(rows)).not.toContain("CANARY_SECRET_VALUE_123");

			expect(() =>
				sink.entry(start.turnId, {
					executorEntryId: "pi_reserved",
					parts: [{ role: "assistant", kind: "diff_card", payload: { title: "x", diff: "y" } }],
				}),
			).toThrow("reserved");

			sink.settled(start.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "pi_final",
					parts: [{ role: "assistant", kind: "message", payload: { text: "final answer" } }],
				},
				usage: { input: 1, output: 2 },
			});
			const turn = world.store.sqlite
				.query("SELECT status, error_reason, usage_json, provider_calls FROM session_turn WHERE id = ?;")
				.get(start.turnId) as { status: string; error_reason: string | null; usage_json: string; provider_calls: number };
			expect(turn).toMatchObject({
				status: "confirmed",
				error_reason: null,
				provider_calls: 1,
			});
			expect(JSON.parse(turn.usage_json)).toEqual({ input: 1, output: 2 });
			const finalRows = world.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE executor_ref = 'pi_final:0';")
				.all() as Array<{ payload_json: string }>;
			expect(finalRows.length).toBe(1);
			expect(JSON.parse(finalRows[0]?.payload_json ?? "{}")).toEqual({ text: "final answer" });
			expect(events.at(-1)?.event).toBe("turn");
			expect(events.at(-1)?.data.status).toBe("confirmed");

			sink.fragment(start.turnId, "late text");
			expect(world.logs.some((line) => line.includes("late_callback_fenced"))).toBe(true);
			unsubscribe();
		} finally {
			world.store.sqlite.close();
		}
	});

	test("failed settlement stores the partial, notice and error event", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			const events: Array<{ event: string; data: Record<string, unknown> }> = [];
			world.service.hub.subscribe(`session:${session.id}`, (event) => {
				events.push({ event: event.event, data: event.data as Record<string, unknown> });
			});
			const { start, sink } = await sendAndStart(world, session.id, "hello", "req-failed-0001");
			sink.fragment(start.turnId, "partial CANARY_SECRET_VALUE_123");
			sink.settled(start.turnId, { kind: "failed", code: "provider_failed" });
			const rows = world.store.sqlite
				.query("SELECT seq, role, kind, partial, payload_json FROM session_entry WHERE turn_id = ? ORDER BY seq;")
				.all(start.turnId) as Array<{ seq: number; role: string; kind: string; partial: number; payload_json: string }>;
			expect(rows.some((row) => row.kind === "interrupt" && row.partial === 1 && row.role === "assistant")).toBe(true);
			expect(rows.at(-1)?.kind).toBe("notice");
			expect(JSON.stringify(rows)).not.toContain("CANARY_SECRET_VALUE_123");
			const turn = world.store.sqlite
				.query("SELECT status, error_reason FROM session_turn WHERE id = ?;")
				.get(start.turnId) as { status: string; error_reason: string };
			expect(turn).toEqual({ status: "interrupted", error_reason: "provider_failed" });
			expect(events.some((event) => event.event === "error" && event.data.code === "provider_failed")).toBe(true);

			// confirmed without a final answer becomes interrupted provider_failed
			const second = await sendAndStart(world, session.id, "second", "req-failed-0002");
			second.sink.settled(second.start.turnId, { kind: "confirmed", finalEntry: undefined });
			const secondTurn = world.store.sqlite
				.query("SELECT status, error_reason FROM session_turn WHERE id = ?;")
				.get(second.start.turnId) as { status: string; error_reason: string };
			expect(secondTurn).toEqual({ status: "interrupted", error_reason: "provider_failed" });
		} finally {
			world.store.sqlite.close();
		}
	});

	test("redacts credentials and provider keys before storing and never leaks canaries", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			const { start, sink } = await sendAndStart(
				world,
				session.id,
				"token sk-abcdefghijklmnopqrstuvwxyz012345 and ghp_abcdefghijklmnopqrstuvwxyz0123456789",
				"req-redact-0001",
			);
			sink.entry(start.turnId, {
				executorEntryId: "pi_tool",
				parts: [
					{
						role: "tool",
						kind: "tool_result",
						payload: {
							callId: "c",
							isError: false,
							outputPreview: `x${"a".repeat(1000)} CANARY_SECRET_VALUE_123`,
							truncated: false,
						},
					},
				],
			});
			const rows = world.store.sqlite.query("SELECT payload_json FROM session_entry;").all() as Array<{ payload_json: string }>;
			const allText = JSON.stringify(rows);
			expect(allText).not.toContain("CANARY_SECRET_VALUE_123");
			expect(allText).not.toContain("sk-abcdefghijklmnopqrstuvwxyz012345");
			expect(allText).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
			expect(allText).toContain("[redacted:aurora]");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("replays resync and valid cursors over SSE, including invalid cursor resync", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			const { start, sink } = await sendAndStart(world, session.id, "hello", "req-sse-000001");
			sink.entry(start.turnId, {
				executorEntryId: "pi_ans",
				parts: [{ role: "assistant", kind: "message", payload: { text: "done" } }],
			});
			sink.settled(start.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "pi_ans",
					parts: [{ role: "assistant", kind: "message", payload: { text: "done" } }],
				},
			});
			const head = (world.store.sqlite.query("SELECT MAX(seq) AS seq FROM session_entry;").get() as { seq: number }).seq;

			const resyncResponse = world.service.openSessionEvents(session.id, new URL(`http://x/api/sessions/${session.id}/events`));
			expect(resyncResponse.headers.get("content-type")).toBe("text/event-stream");
			expect(resyncResponse.headers.get("cache-control")).toBe("no-store");
			expect(resyncResponse.headers.get("x-accel-buffering")).toBe("no");
			const reader = new SseReader(resyncResponse.body as unknown as SseBodyLike);
			const resync = await reader.next();
			expect(resync.event).toBe("resync");
			const resyncJson = resync.json as {
				headSeq: number;
				entries: Array<{ seq: number }>;
				turns: Array<{ status: string }>;
			};
			expect(resyncJson.headSeq).toBe(head);
			expect(resyncJson.entries.map((entry) => entry.seq)).toEqual(
				Array.from({ length: head }, (_, index) => index + 1),
			);
			expect(resyncJson.turns[0]?.status).toBe("confirmed");
			await reader.cancel();

			for (const invalid of ["-1", "abc", "1e3", "", "01", "1234567890123456", "99"]) {
				const response = world.service.openSessionEvents(
					session.id,
					new URL(`http://x/api/sessions/${session.id}/events?after=${invalid}`),
				);
				const invalidReader = new SseReader(response.body as unknown as SseBodyLike);
				expect((await invalidReader.next()).event).toBe("resync");
				await invalidReader.cancel();
			}

			const afterResponse = world.service.openSessionEvents(
				session.id,
				new URL(`http://x/api/sessions/${session.id}/events?after=${head}`),
			);
			const afterReader = new SseReader(afterResponse.body as unknown as SseBodyLike);
			const turnEvent = await afterReader.next();
			expect(turnEvent.event).toBe("turn");
			expect((turnEvent.json as { status: string }).status).toBe("confirmed");
			await afterReader.cancel();
		} finally {
			world.store.sqlite.close();
		}
	});

	test("subscribes before reading so an entry committed in between is delivered once", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			const { start, sink } = await sendAndStart(world, session.id, "race", "req-sse-race01");
			sink.entry(start.turnId, {
				executorEntryId: "pi_before",
				parts: [{ role: "assistant", kind: "message", payload: { text: "before" } }],
			});
			const response = world.service.openSessionEvents(
				session.id,
				new URL(`http://x/api/sessions/${session.id}/events?after=2`),
			);
			// A commit after subscribe but before the client reads must show up once.
			sink.entry(start.turnId, {
				executorEntryId: "pi_mid",
				parts: [{ role: "assistant", kind: "message", payload: { text: "mid" } }],
			});
			const reader = new SseReader(response.body as unknown as SseBodyLike);
			const events: ParsedSse[] = [];
			for (let index = 0; index < 2; index += 1) {
				events.push(await reader.next());
			}
			const entryEvents = events.filter((event) => event.event === "entry");
			expect(entryEvents.length).toBe(1);
			const firstEntry = entryEvents[0];
			if (firstEntry === undefined) {
				throw new Error("missing entry event");
			}
			expect((firstEntry.json as { payload: { text: string } }).payload.text).toBe("mid");
			await reader.cancel();
		} finally {
			world.store.sqlite.close();
		}
	});

	test("health counts active sessions from the session probe", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ projectId: world.projectId });
			expect(world.service.countActiveSessions()).toBe(0);
			const { start } = await sendAndStart(world, session.id, "active", "req-active-0001");
			expect(world.service.countActiveSessions()).toBe(1);
			world.executor.sinks.at(-1)?.settled(start.turnId, { kind: "aborted" });
			expect(world.service.countActiveSessions()).toBe(0);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("migration v4 gets a staged backup and applies v5 and v6", () => {
		const profileDir = join(testRoot(), "s1-migrate");
		mkdirSync(profileDir, { recursive: true });
		const path = join(profileDir, "aurora.sqlite");
		const all = composedMigrations().filter((migration) => migration.version <= 6);
		const v4 = all.filter((migration) => migration.version <= 4);
		expect(v4.map((migration) => migration.version)).toEqual([1, 2, 3, 4]);
		const store = openStore(path, 4);
		runMigrations({
			store,
			migrations: v4,
			profileDir,
			instanceId: "v4",
			now: () => new Date("2026-12-29T12:00:00.000Z"),
		});
		const outcome = runMigrations({
			store,
			migrations: all,
			profileDir,
			instanceId: "v6",
			now: () => new Date("2026-12-30T12:00:00.000Z"),
		});
		expect(outcome.fromVersion).toBe(4);
		expect(outcome.toVersion).toBe(6);
		expect(readStoreVersion(path)).toBe(6);
		expect(outcome.backupPath).not.toBeNull();
		const backups = readdirSync(join(profileDir, "backups"));
		expect(backups).toContain("aurora-2026-12-30T12-00-00-000Z-v4.sqlite");
		expect(backups).toContain("aurora-2026-12-29T12-00-00-000Z-v0.sqlite");
		expect(existsSync(outcome.backupPath ?? "")).toBe(true);
		store.sqlite.close();
	});
});
