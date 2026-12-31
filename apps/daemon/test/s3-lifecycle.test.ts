import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createComposedPrepare, composedMigrations, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createAuthority, type Authority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import {
	appendSessionEntry,
	findEntryByExecutorRef,
	findEntryByExecKey,
	findSessionById,
	findTurnById,
	insertSession,
	insertTurn,
	listAllEntries,
	listTurns,
	updateTurn,
	type SessionRecord,
} from "../src/entities/session";
import { createPiSessionService, recoverSessionsBeforeBind, type PiSessionService } from "../src/features/pi-session";
import { createRegisterProject } from "../src/features/register-project";
import { createGrantAuthority } from "../src/features/grant-authority";
import type {
	ProviderExecutor,
	StartTurnInput,
	ToolGateDecision,
	ToolGateDelivery,
	ToolGateReference,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { createPiAuthFileStore, createPiDurableExecutor } from "../src/shared/provider-executor";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { resolveAuroraPaths } from "@aurora/runner";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { daemonRoot, testRoot, waitFor } from "./support";

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	preflightResult: Awaited<ReturnType<ProviderExecutor["preflight"]>> = { ok: true };
	readonly startInputs: StartTurnInput[] = [];
	readonly sinks: TurnSink[] = [];
	readonly aborted: string[] = [];
	readyPromise: Promise<void> = Promise.resolve();
	reconcileResult: Awaited<ReturnType<ProviderExecutor["reconcile"]>> = [];
	reconcileError: Error | null = null;
	openCount = 0;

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

	ready(): Promise<void> {
		return this.readyPromise;
	}

	async preflight(): Promise<Awaited<ReturnType<ProviderExecutor["preflight"]>>> {
		return this.preflightResult;
	}

	async openConversation(): Promise<{ executorRef: string }> {
		this.openCount += 1;
		return { executorRef: "conv_scripted_1" };
	}

	async startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle"> {
		this.startInputs.push(input);
		this.sinks.push(sink);
		return "accepted";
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

	async fork(): Promise<{ executorRef: string }> {
		return { executorRef: "conv_fork" };
	}

	async reconcile() {
		if (this.reconcileError !== null) {
			throw this.reconcileError;
		}
		return this.reconcileResult;
	}

	async close(): Promise<void> {}
}

function openWorld(): {
	readonly store: Store;
	readonly authority: Authority;
	readonly service: PiSessionService;
	readonly executor: ScriptedExecutor;
	readonly profileDir: string;
} {
	const profileDir = join(testRoot(), `s3-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s3" });
	const authority = createAuthority({ store });
	const projectRepository = createProjectRepository();
	const executor = new ScriptedExecutor();
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: createRedactor(),
	});
	return { store, authority, service, executor, profileDir };
}

function makeSession(
	store: Store,
	authority: Authority,
	overrides: Partial<SessionRecord> = {},
): SessionRecord {
	const now = new Date().toISOString();
	const record: SessionRecord = {
		id: `ses_${Math.random().toString(36).slice(2)}`,
		projectId: null,
		cwd: testRoot(),
		title: "",
		modelRef: "faux/faux-1",
		thinkingLevel: "high",
		permissionMode: "ask",
		status: "open",
		executorRef: null,
		executorState: "ready",
		forkedFromSessionId: null,
		forkedAtSeq: null,
		rev: 0,
		lastActiveAt: now,
		createdAt: now,
		closedAt: null,
		worktreeProvider: null,
		worktreePath: null,
		worktreeLabel: null,
		worktreeLeaseId: null,
		worktreeLeaseHolder: null,
		worktreeRootIdentity: null,
		worktreeGitDir: null,
		worktreeCommonDir: null,
		worktreeBaseSha: null,
		worktreeIgnoredManifest: null,
		worktreeState: null,
		worktreeReason: null,
		handoffTurnId: null,
		handoffRequestId: null,
		handoffRequestedAt: null,
		settledAt: null,
		...overrides,
	};
	authority.run(
		"session.create",
		{ origin: "operator", projectId: record.projectId, sessionId: record.id },
		(ctx, tx) => {
			insertSession(ctx, tx, record);
		},
		undefined,
	);
	return record;
}

function seedTurn(
	store: Store,
	authority: Authority,
	sessionId: string,
	input: {
		readonly turnId: string;
		readonly status: "queued" | "running" | "recovering";
		readonly seq: number;
		readonly execKey?: string;
	},
): void {
	const now = new Date().toISOString();
	authority.run(
		"session.record",
		{ origin: "system", sessionId },
		(ctx, tx) => {
			insertTurn(ctx, tx, {
				id: input.turnId,
				sessionId,
				status: input.status,
				modelRef: "faux/faux-1",
				thinkingLevel: "high",
				providerCalls: input.status === "queued" ? 0 : 1,
				errorReason: null,
				executorGeneration: input.status === "queued" ? null : "scripted:1",
				executorRef: null,
				usageJson: null,
				rev: 0,
				createdAt: now,
				startedAt: input.status === "queued" ? null : now,
				finishedAt: null,
			});
			appendSessionEntry(ctx, tx, {
				sessionId,
				turnId: input.turnId,
				role: "user",
				kind: "message",
				partial: false,
				payloadJson: JSON.stringify({ text: "seed" }),
				execKey: input.execKey ?? `exe_${input.turnId}`,
				requestId: `req_${input.turnId}`,
				createdAt: now,
			});
			const turn = findTurnById(tx, input.turnId);
			const rev = turn?.rev ?? 0;
			updateTurn(ctx, tx, input.turnId, { rev: rev + 1 });
		},
		undefined,
	);
}

function makeRepo(): string {
	const path = join(testRoot(), `s3-repo-${Date.now()}`);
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
	return realpathSync(path);
}

describe("S3 abort and executor loss", () => {
	test("aborting a running turn linearizes the transaction and writes a partial and notice", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const result = await world.service.sendMessage(session.id, {
				requestId: "req-abort-0001",
				content: "hello",
			});
			expect(result.status).toBe(202);
			await waitFor(() => world.executor.sinks.length > 0);
			const sink = world.executor.sinks[0] as TurnSink;
			const turnId = result.receipt.turnId;
			sink.fragment(turnId, "partial text");
			const abort = await world.service.abortSession(session.id);
			expect(abort).toEqual({ aborted: true });
			const turn = world.store.sqlite
				.query("SELECT status, error_reason FROM session_turn WHERE id = ?;")
				.get(turnId) as { status: string; error_reason: string };
			expect(turn).toEqual({ status: "interrupted", error_reason: "aborted" });
			const entries = world.store.sqlite
				.query("SELECT kind, role, partial, payload_json FROM session_entry WHERE turn_id = ? ORDER BY seq;")
				.all(turnId) as Array<{ kind: string; role: string; partial: number; payload_json: string }>;
			expect(entries.some((entry) => entry.kind === "interrupt" && entry.partial === 1)).toBe(true);
			expect(entries.some((entry) => entry.kind === "notice")).toBe(true);
			expect(world.executor.aborted).toContain("conv_scripted_1");

			// Idle abort writes nothing.
			const before = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			expect(await world.service.abortSession(session.id)).toEqual({ aborted: true });
			const after = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			expect(after).toBe(before);

			// Late callbacks after abort are fenced.
			sink.fragment(turnId, "late fragment");
			sink.settled(turnId, { kind: "confirmed" });
			expect(world.store.sqlite.query("SELECT status FROM session_turn WHERE id = ?;").get(turnId)).toEqual({
				status: "interrupted",
			});

			// The session still accepts a new message.
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-after-abort-01",
				content: "again",
			});
			expect(second.status).toBe(202);
			expect(world.executor.startInputs.length).toBe(2);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("abort over HTTP accepts an empty body and {} and returns 200", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s3-http-data"),
		});
		const executor = new ScriptedExecutor();
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			recoveryHooks: composedRecoveryHooks(),
			prepare: createComposedPrepare({ executor }),
		});
		try {
			const chatDir = join(testRoot(), "s3-chat");
			mkdirSync(chatDir, { recursive: true });
			const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
			const post = (path: string, body?: unknown) =>
				fetch(`http://127.0.0.1:${daemon.port}${path}`, {
					method: "POST",
					headers,
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			const sessionResponse = await post("/api/sessions", {
				cwd: chatDir,
				modelRef: "faux/faux-1",
			});
			const session = (await sessionResponse.json()) as { session: { id: string } };
			const send = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-http-abort01",
				content: "hello",
			});
			expect(send.status).toBe(202);
			await waitFor(() => executor.sinks.length > 0);
			const abortEmpty = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/abort`,
				{ method: "POST", headers: { authorization: `Bearer ${daemon.token}` } },
			);
			expect(abortEmpty.status).toBe(200);
			expect(await abortEmpty.json()).toEqual({ aborted: true });
			const abortEmptyObject = await post(`/api/sessions/${session.session.id}/abort`, {});
			expect(abortEmptyObject.status).toBe(200);
		} finally {
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});

	test("executor loss interrupts the turn, the queued successor and does not restart", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority, { executorRef: "conv_scripted_1" });
			const result = await world.service.sendMessage(session.id, {
				requestId: "req-lost-00001",
				content: "hello",
			});
			await waitFor(() => world.executor.sinks.length > 0);
			const sink = world.executor.sinks[0] as TurnSink;
			const activeTurn = result.receipt.turnId;
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_queued_1",
				status: "queued",
				seq: 2,
			});
			sink.fragment(activeTurn, "some partial");
			sink.settled(activeTurn, { kind: "lost" });
			const active = world.store.sqlite
				.query("SELECT status, error_reason FROM session_turn WHERE id = ?;")
				.get(activeTurn) as { status: string; error_reason: string };
			expect(active).toEqual({ status: "interrupted", error_reason: "executor_lost" });
			const queued = world.store.sqlite
				.query("SELECT status, error_reason FROM session_turn WHERE id = 'trn_queued_1';")
				.get() as { status: string; error_reason: string };
			expect(queued).toEqual({ status: "interrupted", error_reason: "executor_lost" });
			const entries = world.store.sqlite
				.query("SELECT kind, turn_id FROM session_entry ORDER BY seq;")
				.all() as Array<{ kind: string; turn_id: string | null }>;
			expect(entries.some((entry) => entry.turn_id === "trn_queued_1" && entry.kind === "notice")).toBe(true);
			expect(entries.some((entry) => entry.turn_id === activeTurn && entry.kind === "interrupt")).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(world.executor.startInputs.length).toBe(1);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a send waiting on ready answers 503 daemon_stopping when the daemon stops", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const controller = new AbortController();
			const executor = new ScriptedExecutor();
			executor.readyPromise = new Promise(() => {});
			const service = createPiSessionService({
				store: world.store,
				authority: world.authority,
				projectRepository: createProjectRepository(),
				executor,
				redaction: createRedactor(),
				shutdownSignal: controller.signal,
			});
			const sending = service.sendMessage(session.id, {
				requestId: "req-ready-wait01",
				content: "hello",
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			controller.abort();
			await expect(sending).rejects.toMatchObject({ code: "daemon_stopping", httpStatus: 503 });
			const rows = world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number };
			expect(rows.count).toBe(0);
		} finally {
			world.store.sqlite.close();
		}
	});
});

describe("S3 recovery and fencing", () => {
	test("startup recovery marks running turns recovering and queued turns interrupted", () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_running",
				status: "running",
				seq: 1,
			});
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_queued",
				status: "queued",
				seq: 2,
			});
			recoverSessionsBeforeBind(world.store, world.authority);
			const turns = unitOfWork(world.store, (tx) => listTurns(tx, session.id));
			const running = turns.find((turn) => turn.id === "trn_running");
			const queued = turns.find((turn) => turn.id === "trn_queued");
			expect(running?.status).toBe("recovering");
			expect(queued?.status).toBe("interrupted");
			expect(queued?.errorReason).toBe("daemon_restart");
			const notice = world.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE turn_id = 'trn_queued' AND kind = 'notice';")
				.get() as { payload_json: string };
			expect(JSON.parse(notice.payload_json)).toMatchObject({
				text: "The daemon stopped before this message was sent; it was not sent.",
			});
		} finally {
			world.store.sqlite.close();
		}
	});

	test("reconcile confirms a committed answer and projects it idempotently", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority, { executorRef: "12" });
			const now = new Date().toISOString();
			world.authority.run(
				"session.record",
				{ origin: "system", sessionId: session.id },
				(ctx, tx) => {
					insertTurn(ctx, tx, {
						id: "trn_rec_1",
						sessionId: session.id,
						status: "recovering",
						modelRef: "faux/faux-1",
						thinkingLevel: "high",
						providerCalls: 1,
						errorReason: null,
						executorGeneration: "scripted:1",
						executorRef: "12",
						usageJson: null,
						rev: 0,
						createdAt: now,
						startedAt: now,
						finishedAt: null,
					});
					appendSessionEntry(ctx, tx, {
						sessionId: session.id,
						turnId: "trn_rec_1",
						role: "user",
						kind: "message",
						partial: false,
						payloadJson: JSON.stringify({ text: "hello" }),
						execKey: "exe_rec_1",
						requestId: "req_rec_1",
						createdAt: now,
					});
					updateTurn(ctx, tx, "trn_rec_1", { rev: 1 });
				},
				undefined,
			);
			world.executor.reconcileResult = [
				{
					executorEntryId: "10",
					execKey: "exe_rec_1",
					parts: [{ role: "user", kind: "message", payload: { text: "hello" } }],
				},
				{
					executorEntryId: "11",
					parts: [{ role: "assistant", kind: "message", payload: { text: "committed answer" } }],
				},
			];
			await world.service.reconcileRecovering(world.executor);
			await world.service.reconcileRecovering(world.executor);
			const turn = unitOfWork(world.store, (tx) => findTurnById(tx, "trn_rec_1"));
			expect(turn?.status).toBe("confirmed");
			const userEntry = unitOfWork(world.store, (tx) => findEntryByExecKey(tx, "exe_rec_1"));
			expect(userEntry?.executorRef).toBe("10:0");
			const finalEntry = unitOfWork(world.store, (tx) =>
				findEntryByExecutorRef(tx, session.id, "11:0"),
			);
			expect(finalEntry).not.toBeNull();
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			expect(entries.filter((entry) => entry.executorRef === "11:0").length).toBe(1);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("reconcile projects an aborted partial and interrupts with the restart notice", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority, { executorRef: "20" });
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_rec_2",
				status: "recovering",
				seq: 1,
				execKey: "exe_rec_2",
			});
			world.executor.reconcileResult = [
				{
					executorEntryId: "21",
					execKey: "exe_rec_2",
					parts: [{ role: "user", kind: "message", payload: { text: "seed" } }],
				},
				{
					executorEntryId: "22",
					parts: [
						{
							role: "assistant",
							kind: "interrupt",
							partial: true,
							payload: { text: "partial", partial: true },
						},
					],
				},
			];
			await world.service.reconcileRecovering(world.executor);
			const turn = unitOfWork(world.store, (tx) => findTurnById(tx, "trn_rec_2"));
			expect(turn?.status).toBe("interrupted");
			expect(turn?.errorReason).toBe("daemon_restart");
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			expect(entries.some((entry) => entry.kind === "interrupt" && entry.partial)).toBe(true);
			const notice = entries.at(-1);
			expect(notice?.kind).toBe("notice");
			expect(JSON.parse(notice?.payloadJson ?? "{}")).toMatchObject({
				text: "The daemon stopped while this turn was running; nothing was resent.",
			});
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a missing executor reference marks the session diverged and fails sends", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority, { executorRef: "missing" });
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_div_1",
				status: "recovering",
				seq: 1,
				execKey: "exe_div_1",
			});
			world.executor.reconcileError = new Error("conversation_missing");
			await world.service.reconcileRecovering(world.executor);
			const updated = unitOfWork(world.store, (tx) => findSessionById(tx, session.id));
			expect(updated?.executorState).toBe("diverged");
			await expect(
				world.service.sendMessage(session.id, { requestId: "req-div-00001", content: "hi" }),
			).rejects.toMatchObject({ code: "executor_diverged", httpStatus: 409 });
		} finally {
			world.store.sqlite.close();
		}
	});

	test("scrub unavailability interrupts recovering turns with the unverified notice", () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			seedTurn(world.store, world.authority, session.id, {
				turnId: "trn_unver_1",
				status: "recovering",
				seq: 1,
				execKey: "exe_unver_1",
			});
			world.service.handleExecutorUnavailable();
			const turn = unitOfWork(world.store, (tx) => findTurnById(tx, "trn_unver_1"));
			expect(turn?.status).toBe("interrupted");
			expect(turn?.errorReason).toBe("daemon_restart");
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			const notice = entries.at(-1);
			expect(JSON.parse(notice?.payloadJson ?? "{}")).toMatchObject({
				text: "The daemon stopped while this turn was running; it could not be verified, and nothing was resent.",
			});
		} finally {
			world.store.sqlite.close();
		}
	});


	test("runExternal checks EffectEligibility and the stopping fence for session effects", async () => {
		const world = openWorld();
		try {
			const repo = makeRepo();
			const projectService = createRegisterProject({
				store: world.store,
				authority: world.authority,
			});
			const project = projectService.register({ name: "eligible-project", rootPath: repo });
			const grantService = createGrantAuthority({
				store: world.store,
				projectRepository: createProjectRepository(),
				authority: world.authority,
			});
			grantService.create({
				requestId: "req-elig-edit-0001",
				scope: "always",
				capability: "edit",
				projectId: project.id,
			});
			let eligible = false;
			let stopping = false;
			const gated = createAuthority({
				store: world.store,
				effectEligibility: { isEligible: () => eligible },
				isStopping: () => stopping,
			});
			const input = {
				origin: "session" as const,
				projectId: project.id,
				sessionId: "ses_elig",
				turnId: "trn_elig",
				generation: "gen_1",
				target: "file.txt",
				path: "file.txt",
			};
			let calls = 0;
			await expect(
				gated.runExternal("repo.write", input, async () => {
					calls += 1;
					return "ok";
				}),
			).rejects.toMatchObject({ code: "session_not_eligible" });
			expect(calls).toBe(0);
			eligible = true;
			stopping = true;
			await expect(
				gated.runExternal("repo.write", input, async () => {
					calls += 1;
					return "ok";
				}),
			).rejects.toMatchObject({ code: "daemon_stopping" });
			expect(calls).toBe(0);
			stopping = false;
			await expect(
				gated.runExternal("repo.write", input, async () => {
					calls += 1;
					return "ok";
				}),
			).resolves.toBe("ok");
			expect(calls).toBe(1);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("closing streams ends open SSE readers", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({ cwd: testRoot() });
			const response = world.service.openSessionEvents(
				session.id,
				new URL(`http://x/api/sessions/${session.id}/events`),
			);
			const reader = (response.body as unknown as {
				getReader(): {
					read(): Promise<{ done: boolean; value?: Uint8Array }>;
					cancel(): Promise<void>;
				};
			}).getReader();
			const first = await reader.read();
			expect(first.done).toBe(false);
			world.service.closeStreams();
			const done = await Promise.race([
				reader.read(),
				new Promise<{ done: true }>((resolve) =>
					setTimeout(() => resolve({ done: true }), 500),
				),
			]);
			expect(done.done).toBe(true);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("fencing makes late callbacks write nothing", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const result = await world.service.sendMessage(session.id, {
				requestId: "req-fence-0001",
				content: "hello",
			});
			await waitFor(() => world.executor.sinks.length > 0);
			const sink = world.executor.sinks[0] as TurnSink;
			world.service.fence();
			const before = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			sink.entry(result.receipt.turnId, {
				executorEntryId: "late",
				parts: [{ role: "assistant", kind: "message", payload: { text: "late" } }],
			});
			sink.settled(result.receipt.turnId, { kind: "confirmed" });
			const after = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			expect(after).toBe(before);
			const turn = world.store.sqlite
				.query("SELECT status FROM session_turn WHERE id = ?;")
				.get(result.receipt.turnId) as { status: string };
			expect(turn.status).toBe("running");
		} finally {
			world.store.sqlite.close();
		}
	});
	test("a crashed pi-durable process is scrubbed without provider calls and the next turn answers once", async () => {
		const profileDir = join(testRoot(), "s3-pi-crash-profile");
		mkdirSync(profileDir, { recursive: true });
		const markerPath = join(testRoot(), "s3-pi-crash-marker.json");
		const worker = spawn(
			process.execPath,
			["run", join(daemonRoot, "test/fixtures/s3-pi-crash-worker.ts"), profileDir, markerPath],
			{ stdio: "ignore" },
		);
		const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
		await waitFor(() => existsSync(markerPath), 10000, 20);
		worker.kill("SIGKILL");
		await exited;
		const marker = JSON.parse(readFileSync(markerPath, "utf8")) as {
			executorRef: string;
			turnId: string;
		};
		const faux = fauxProvider({
			models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
		});
		faux.setResponses([fauxAssistantMessage("after restart")]);
		const redactor = createRedactor();
		const driver = createPiDurableExecutor({
			profileDir,
			redactor,
			credentials: createPiAuthFileStore({
				path: join(profileDir, "auth.json"),
				redactor,
			}),
			registerProviders: (models) => {
				models.setProvider(faux.provider);
			},
		});
		try {
			await driver.ready(new AbortController().signal);
			expect(faux.state.callCount).toBe(0);
			const reconciled = await driver.reconcile(marker.executorRef, null);
			expect(reconciled.length).toBeGreaterThanOrEqual(1);
			expect(driver.generation()).toMatch(/^.+:1$/);
			const settles: string[] = [];
			const result = await driver.startTurn(
				{
					executorRef: marker.executorRef,
					turnId: "trn_after_restart",
					execKey: "exe_after_restart",
					history: [],
					content: "after restart",
					mode: "send",
					modelRef: "faux/faux-1",
					thinkingLevel: "high",
				},
				{
					fragment() {},
					entry() {},
					tool() {},
					settled(_turnId, settle) {
						settles.push(settle.kind);
					},
					inputNotPlaced() {},
				},
			);
			expect(result).toBe("accepted");
			await waitFor(() => settles.length > 0, 5000, 20);
			expect(settles).toEqual(["confirmed"]);
			expect(faux.state.callCount).toBe(1);
		} finally {
			await driver.close(1000);
		}
	});

});
