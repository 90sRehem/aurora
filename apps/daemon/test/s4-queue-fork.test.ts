import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { createComposedPrepare, composedMigrations, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createAuthority, type Authority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import {
	appendSessionEntry as appendEntry,
	findSessionById,
	findTurnById,
	insertSession,
	insertTurn,
	listAllEntries,
	listTurns,
	type SessionRecord,
} from "../src/entities/session";
import { createPiSessionService, type PiSessionService } from "../src/features/pi-session";
import type {
	ProviderExecutor,
	StartTurnInput,
	ToolGateDecision,
	ToolGateDelivery,
	ToolGateReference,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { openStore, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	defaultPreflight: Awaited<ReturnType<ProviderExecutor["preflight"]>> = { ok: true };
	preflightQueue: Array<Awaited<ReturnType<ProviderExecutor["preflight"]>>> = [];
	readonly startInputs: StartTurnInput[] = [];
	readonly sinks: TurnSink[] = [];
	readonly aborted: string[] = [];
	readonly forkCalls: Array<{ executorRef: string; atExecutorEntryRef: string }> = [];
	startTurnResult: "accepted" | "idle" = "accepted";
	openCount = 0;
	nextExecutorRef = "conv_scripted_1";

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
		return this.preflightQueue.shift() ?? this.defaultPreflight;
	}

	async openConversation(): Promise<{ executorRef: string }> {
		this.openCount += 1;
		this.nextExecutorRef = `conv_scripted_${this.openCount}`;
		return { executorRef: this.nextExecutorRef };
	}

	async startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle"> {
		this.startInputs.push(input);
		this.sinks.push(sink);
		if (input.mode === "steer") {
			return this.startTurnResult;
		}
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

	async fork(input: {
		executorRef: string;
		atExecutorEntryRef: string;
	}): Promise<{ executorRef: string }> {
		this.forkCalls.push(input);
		return { executorRef: "conv_forked_1" };
	}

	async reconcile() {
		return [];
	}

	async close(): Promise<void> {}
}

function openWorld(): {
	readonly store: Store;
	readonly authority: Authority;
	readonly service: PiSessionService;
	readonly executor: ScriptedExecutor;
} {
	const profileDir = join(testRoot(), `s4-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s4" });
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
	return { store, authority, service, executor };
}

function makeSession(store: Store, authority: Authority, overrides: Partial<SessionRecord> = {}): SessionRecord {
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
		executorRef: "conv_scripted_1",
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

describe("S4 queue, steer and model patching", () => {
	test("queues three sends in order, binds model at enqueue and promotes only after commit", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-queue-0001",
				content: "first",
			});
			expect(first.receipt.acceptedStatus).toBe("running");
			await waitFor(() => world.executor.startInputs.length === 1);
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-queue-0002",
				content: "second",
			});
			expect(second.receipt.acceptedStatus).toBe("queued");
			expect(second.receipt.currentStatus).toBe("queued");
			// Patch the session model: the queued turn keeps its bound model.
			world.service.updateSession(session.id, { modelRef: "faux/faux-2", thinkingLevel: "low" });
			const third = await world.service.sendMessage(session.id, {
				requestId: "req-queue-0003",
				content: "third",
			});
			expect(third.receipt.acceptedStatus).toBe("queued");
			expect(world.executor.startInputs.length).toBe(1);
			const queuedTurns = unitOfWork(world.store, (tx) => listTurns(tx, session.id));
			const queued2 = queuedTurns.find((turn) => turn.id === second.receipt.turnId);
			const queued3 = queuedTurns.find((turn) => turn.id === third.receipt.turnId);
			expect(queued2?.modelRef).toBe("faux/faux-1");
			expect(queued2?.thinkingLevel).toBe("high");
			expect(queued2?.providerCalls).toBe(0);
			expect(queued3?.modelRef).toBe("faux/faux-2");
			expect(queued3?.thinkingLevel).toBe("low");
			expect(queued3?.providerCalls).toBe(0);

			const sink1 = world.executor.sinks[0] as TurnSink;
			sink1.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "101",
					parts: [{ role: "assistant", kind: "message", payload: { text: "one" } }],
				},
			});
			await waitFor(() => world.executor.startInputs.length === 2);
			const secondInput = world.executor.startInputs[1] as StartTurnInput;
			expect(secondInput.turnId).toBe(second.receipt.turnId);
			expect(secondInput.modelRef).toBe("faux/faux-1");
			expect(secondInput.content).toBe("second");
			const promoted2 = unitOfWork(world.store, (tx) => findTurnById(tx, second.receipt.turnId));
			expect(promoted2?.status).toBe("running");
			expect(promoted2?.providerCalls).toBe(1);

			world.executor.sinks[1]?.settled(second.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "102",
					parts: [{ role: "assistant", kind: "message", payload: { text: "two" } }],
				},
			});
			await waitFor(() => world.executor.startInputs.length === 3);
			expect((world.executor.startInputs[2] as StartTurnInput).turnId).toBe(third.receipt.turnId);
			expect((world.executor.startInputs[2] as StartTurnInput).modelRef).toBe("faux/faux-2");
			world.executor.sinks[2]?.settled(third.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "103",
					parts: [{ role: "assistant", kind: "message", payload: { text: "three" } }],
				},
			});
			const turns = unitOfWork(world.store, (tx) => listTurns(tx, session.id));
			expect(turns.map((turn) => turn.status)).toEqual(["confirmed", "confirmed", "confirmed"]);
			expect(world.executor.startInputs.map((input) => input.content)).toEqual([
				"first",
				"second",
				"third",
			]);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a queued turn whose preflight fails becomes refused and the next queued turn runs", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const events: Array<{ event: string; data: Record<string, unknown> }> = [];
			world.service.hub.subscribe(`session:${session.id}`, (event) => {
				events.push({ event: event.event, data: event.data as Record<string, unknown> });
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-prom-00001",
				content: "first",
			});
			await waitFor(() => world.executor.sinks.length === 1);
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-prom-00002",
				content: "second",
			});
			const third = await world.service.sendMessage(session.id, {
				requestId: "req-prom-00003",
				content: "third",
			});
			world.executor.preflightQueue = [
				{ ok: false, code: "provider_not_configured", detail: "no_credential" },
				{ ok: true },
			];
			world.executor.sinks[0]?.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "201",
					parts: [{ role: "assistant", kind: "message", payload: { text: "one" } }],
				},
			});
			await waitFor(() => world.executor.startInputs.length === 2);
			const refused = unitOfWork(world.store, (tx) => findTurnById(tx, second.receipt.turnId));
			expect(refused?.status).toBe("refused");
			expect(refused?.errorReason).toBe("provider_not_configured");
			const thirdRunning = unitOfWork(world.store, (tx) => findTurnById(tx, third.receipt.turnId));
			expect(thirdRunning?.status).toBe("running");
			const notice = world.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE turn_id = ? AND kind = 'notice';")
				.get(second.receipt.turnId) as { payload_json: string };
			expect(JSON.parse(notice.payload_json)).toMatchObject({ code: "no_credential" });
			expect(
				events.some(
					(event) =>
						event.event === "error" &&
						event.data.code === "provider_not_configured",
				),
			).toBe(true);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("steer joins only the running turn, rejects idle/stale targets and records not-placed notices", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const idleSteer = await world.service
				.sendMessage(session.id, {
					requestId: "req-steer-0001",
					content: "steer idle",
					mode: "steer",
					turnId: "trn_missing",
				})
				.catch((error: unknown) => error);
			expect(idleSteer).toMatchObject({ code: "turn_not_running", httpStatus: 409 });

			const first = await world.service.sendMessage(session.id, {
				requestId: "req-steer-0002",
				content: "running",
			});
			await waitFor(() => world.executor.startInputs.length === 1);
			const before = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			const stale = await world.service
				.sendMessage(session.id, {
					requestId: "req-steer-0003",
					content: "stale",
					mode: "steer",
					turnId: "trn_stale",
				})
				.catch((error: unknown) => error);
			expect(stale).toMatchObject({ code: "turn_not_running", httpStatus: 409 });
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count,
			).toBe(before);

			const steer = await world.service.sendMessage(session.id, {
				requestId: "req-steer-0004",
				content: "steer this",
				mode: "steer",
				turnId: first.receipt.turnId,
			});
			expect(steer.status).toBe(202);
			expect(steer.receipt).toMatchObject({
				acceptedStatus: "running",
				turnId: first.receipt.turnId,
			});
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			const steerEntry = entries.find((entry) => entry.execKey === steer.receipt.execKey);
			expect(steerEntry?.turnId).toBe(first.receipt.turnId);
			world.executor.sinks[0]?.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "301",
					parts: [{ role: "assistant", kind: "message", payload: { text: "done" } }],
				},
			});
			const turns = unitOfWork(world.store, (tx) => listTurns(tx, session.id));
			expect(turns.length).toBe(1);
			expect(turns[0]?.status).toBe("confirmed");

			world.executor.startTurnResult = "idle";
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-steer-0005",
				content: "second run",
			});
			await waitFor(
				() => world.executor.startInputs.filter((input) => input.mode === "send").length === 2,
			);
			const secondSinkIndex = world.executor.startInputs.findIndex(
				(input) => input.turnId === second.receipt.turnId,
			);
			expect(secondSinkIndex).toBeGreaterThanOrEqual(0);
			const beforeIdle = (world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			await expect(
				world.service.sendMessage(session.id, {
					requestId: "req-steer-0006",
					content: "idle steer",
					mode: "steer",
					turnId: second.receipt.turnId,
				}),
			).rejects.toMatchObject({ code: "turn_not_running", httpStatus: 409 });
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count,
			).toBe(beforeIdle);

			// Pi accepted but withdrew the steer before placement.
			world.executor.startTurnResult = "accepted";
			const acceptedSteer = await world.service.sendMessage(session.id, {
				requestId: "req-steer-0007",
				content: "withdrawn steer",
				mode: "steer",
				turnId: second.receipt.turnId,
			});
			world.executor.sinks[secondSinkIndex]?.inputNotPlaced(acceptedSteer.receipt.execKey);
			const afterWithdraw = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			const index = afterWithdraw.findIndex((entry) => entry.execKey === acceptedSteer.receipt.execKey);
			expect(index).toBeGreaterThanOrEqual(0);
			const notice = afterWithdraw[index + 1];
			expect(notice?.kind).toBe("notice");
			expect(JSON.parse(notice?.payloadJson ?? "{}")).toMatchObject({
				text: "This steer was not sent.",
			});
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a confirmed settle without its own final entry interrupts the turn and its queued successors", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-empty-final-1",
				content: "first",
			});
			await waitFor(() => world.executor.startInputs.length === 1);
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-empty-final-2",
				content: "second",
			});
			const third = await world.service.sendMessage(session.id, {
				requestId: "req-empty-final-3",
				content: "third",
			});
			world.executor.sinks[0]?.settled(first.receipt.turnId, { kind: "confirmed" });
			const turns = unitOfWork(world.store, (tx) => listTurns(tx, session.id));
			expect(turns.map((turn) => turn.status)).toEqual([
				"interrupted",
				"interrupted",
				"interrupted",
			]);
			expect(turns.map((turn) => turn.errorReason)).toEqual([
				"provider_failed",
				"provider_failed",
				"provider_failed",
			]);
			expect(second.receipt.acceptedStatus).toBe("queued");
			expect(third.receipt.acceptedStatus).toBe("queued");
			expect(world.executor.startInputs.length).toBe(1);
			const fourth = await world.service.sendMessage(session.id, {
				requestId: "req-empty-final-4",
				content: "fourth",
			});
			expect(fourth.receipt.acceptedStatus).toBe("running");
			await waitFor(() => world.executor.startInputs.length === 2);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a confirmed settle requires its own final entry, not an earlier assistant message", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-own-final-1",
				content: "first",
			});
			await waitFor(() => world.executor.startInputs.length === 1);
			const sink = world.executor.sinks[0];
			sink?.entry(first.receipt.turnId, {
				executorEntryId: "900",
				parts: [{ role: "assistant", kind: "message", payload: { text: "earlier text" } }],
			});
			sink?.settled(first.receipt.turnId, { kind: "confirmed" });
			const turn = unitOfWork(world.store, (tx) => findTurnById(tx, first.receipt.turnId));
			expect(turn?.status).toBe("interrupted");
			expect(turn?.errorReason).toBe("provider_failed");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("sendMessage promotes a stale queued turn when no turn is active", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const createdAt = new Date().toISOString();
			world.authority.run(
				"session.message",
				{ origin: "operator", projectId: null, sessionId: session.id },
				(ctx, tx) => {
					insertTurn(ctx, tx, {
						id: "trn_stale_queued",
						sessionId: session.id,
						status: "queued",
						modelRef: "faux/faux-1",
						thinkingLevel: "high",
						providerCalls: 0,
						errorReason: null,
						executorGeneration: null,
						executorRef: "conv_scripted_1",
						usageJson: null,
						rev: 0,
						createdAt,
						startedAt: null,
						finishedAt: null,
					});
					appendEntry(ctx, tx, {
						sessionId: session.id,
						turnId: "trn_stale_queued",
						role: "user",
						kind: "message",
						partial: false,
						payloadJson: JSON.stringify({ text: "stale" }),
						execKey: "exe_stale_queued",
						requestId: "req-stale-queued",
						createdAt,
						minRev: 0,
					});
				},
				undefined,
			);
			const sent = await world.service.sendMessage(session.id, {
				requestId: "req-after-stale",
				content: "new",
			});
			expect(sent.receipt.acceptedStatus).toBe("queued");
			await waitFor(() => world.executor.startInputs.length === 1);
			expect(world.executor.startInputs[0]?.turnId).toBe("trn_stale_queued");
			expect(world.executor.startInputs[0]?.content).toBe("stale");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("PATCH stores title, model and thinking, audits, and refuses invalid or auto updates", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const patched = world.service.updateSession(session.id, {
				title: "New title",
				modelRef: "faux/faux-9",
				thinkingLevel: "low",
			});
			expect(patched).toMatchObject({
				title: "New title",
				modelRef: "faux/faux-9",
				thinkingLevel: "low",
			});
			const audits = world.store.sqlite
				.query("SELECT action, origin, outcome FROM effect_audit WHERE action = 'session.update';")
				.all() as Array<{ action: string; origin: string; outcome: string }>;
			expect(audits).toEqual([{ action: "session.update", origin: "operator", outcome: "completed" }]);
			expect(() => world.service.updateSession(session.id, {})).toThrow("At least one field");
			expect(() =>
				world.service.updateSession(session.id, { permissionMode: "auto" }),
			).toThrow("Auto edit mode");
			try {
				world.service.updateSession(session.id, { permissionMode: "auto" });
			} catch (error) {
				expect(error).toMatchObject({ code: "auto_mode_unavailable", httpStatus: 422 });
			}
		} finally {
			world.store.sqlite.close();
		}
	});
});

describe("S4 fork", () => {
	test("forks at a safe cut, remaps turns, and refuses unsafe or out-of-range cuts", async () => {
		const world = openWorld();
		try {
			const session = makeSession(world.store, world.authority);
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-fork-0001",
				content: "one",
			});
			await waitFor(() => world.executor.sinks.length === 1);
			world.executor.sinks[0]?.entry(first.receipt.turnId, {
				executorEntryId: "401",
				parts: [{ role: "assistant", kind: "message", payload: { text: "answer one" } }],
			});
			world.executor.sinks[0]?.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "401",
					parts: [{ role: "assistant", kind: "message", payload: { text: "answer one" } }],
				},
			});
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-fork-0002",
				content: "two",
			});
			await waitFor(() => world.executor.sinks.length === 2);
			world.executor.sinks[1]?.entry(second.receipt.turnId, {
				executorEntryId: "402",
				parts: [
					{ role: "assistant", kind: "message", payload: { text: "answer two" } },
					{ role: "assistant", kind: "tool_call", payload: { callId: "c1", tool: "read", argsPreview: "x" } },
				],
			});
			world.executor.sinks[1]?.settled(second.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "402",
					parts: [
						{ role: "assistant", kind: "message", payload: { text: "answer two" } },
						{ role: "assistant", kind: "tool_call", payload: { callId: "c1", tool: "read", argsPreview: "x" } },
					],
				},
			});
			const parentEntries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			expect(parentEntries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);
			const unsafe = await world.service
				.forkSession(session.id, { atSeq: 4 })
				.catch((error: unknown) => error);
			expect(unsafe).toMatchObject({
				code: "fork_cut_unsafe",
				httpStatus: 422,
				details: { nearestSafeSeq: 2 },
			});
			const outOfRange = await world.service
				.forkSession(session.id, { atSeq: 99 })
				.catch((error: unknown) => error);
			expect(outOfRange).toMatchObject({ code: "fork_seq_out_of_range", httpStatus: 422 });

			const child = await world.service.forkSession(session.id, { atSeq: 2 });
			expect(child).toMatchObject({
				status: "open",
				permissionMode: "ask",
				executorState: "ready",
				forkedFromSessionId: session.id,
				forkedAtSeq: 2,
				headSeq: 2,
				title: "one (fork)",
			});
			expect(world.executor.forkCalls).toEqual([
				{ executorRef: "conv_scripted_1", atExecutorEntryRef: "401:0" },
			]);
			const childEntries = unitOfWork(world.store, (tx) => listAllEntries(tx, child.id));
			expect(childEntries.map((entry) => entry.seq)).toEqual([1, 2]);
			expect(childEntries.map((entry) => JSON.parse(entry.payloadJson))).toEqual(
				parentEntries.slice(0, 2).map((entry) => JSON.parse(entry.payloadJson)),
			);
			const childTurns = unitOfWork(world.store, (tx) => listTurns(tx, child.id));
			expect(childTurns.length).toBe(1);
			expect(childTurns[0]?.status).toBe("confirmed");
			expect(childTurns[0]?.id).not.toBe(first.receipt.turnId);
			const parentAfter = unitOfWork(world.store, (tx) => findSessionById(tx, session.id));
			expect(parentAfter?.executorRef).toBe("conv_scripted_1");

			const empty = await world.service.forkSession(session.id, { atSeq: 0 });
			expect(empty.headSeq).toBe(0);
			expect(empty.forkedAtSeq).toBe(0);
			expect(unitOfWork(world.store, (tx) => listAllEntries(tx, empty.id))).toEqual([]);
			expect(world.executor.openCount).toBeGreaterThanOrEqual(1);
			expect(empty.executorState).toBe("ready");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("redo re-forks a child left in executorState forking", async () => {
		const world = openWorld();
		try {
			const parent = makeSession(world.store, world.authority, { executorRef: "conv_parent" });
			const now = new Date().toISOString();
			const child: SessionRecord = {
				id: "ses_forking_child",
				projectId: null,
				cwd: testRoot(),
				title: "one (fork)",
				modelRef: "faux/faux-1",
				thinkingLevel: "high",
				permissionMode: "ask",
				status: "open",
				executorRef: null,
				executorState: "forking",
				forkedFromSessionId: parent.id,
				forkedAtSeq: 2,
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
			};
			world.authority.run(
				"session.create",
				{ origin: "operator", projectId: null, sessionId: child.id },
				(ctx, tx) => {
					insertSession(ctx, tx, child);
					insertTurn(ctx, tx, {
						id: "trn_child_1",
						sessionId: child.id,
						status: "confirmed",
						modelRef: "faux/faux-1",
						thinkingLevel: "high",
						providerCalls: 1,
						errorReason: null,
						executorGeneration: "gen",
						executorRef: null,
						usageJson: null,
						rev: 1,
						createdAt: now,
						startedAt: now,
						finishedAt: now,
					});
					const entry = world.store.sqlite
						.query("SELECT 1;")
						.get() as { "1": number };
					void entry;
				},
				undefined,
			);
			// Add a copied entry with an executor_ref.
			const { appendSessionEntry } = await import("../src/entities/session");
			world.authority.run(
				"session.record",
				{ origin: "system", sessionId: child.id },
				(ctx, tx) => {
					appendSessionEntry(ctx, tx, {
						sessionId: child.id,
						turnId: "trn_child_1",
						role: "assistant",
						kind: "message",
						partial: false,
						payloadJson: JSON.stringify({ text: "answer" }),
						executorRef: "501:0",
						createdAt: now,
					});
				},
				undefined,
			);
			await world.service.reconcileRecovering(world.executor);
			expect(world.executor.forkCalls).toEqual([
				{ executorRef: "conv_parent", atExecutorEntryRef: "501:0" },
			]);
			const updated = unitOfWork(world.store, (tx) => findSessionById(tx, child.id));
			expect(updated?.executorRef).toBe("conv_forked_1");
			expect(updated?.executorState).toBe("ready");
		} finally {
			world.store.sqlite.close();
		}
	});
});

describe("S4 HTTP guards", () => {
	test("PATCH validates media type and fork accepts optional bodies", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s4-http-data"),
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
			const chatDir = join(testRoot(), "s4-chat");
			mkdirSync(chatDir, { recursive: true });
			const authHeader = { authorization: `Bearer ${daemon.token}` };
			const create = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
				method: "POST",
				headers: { ...authHeader, "content-type": "application/json" },
				body: JSON.stringify({ cwd: chatDir, modelRef: "faux/faux-1" }),
			});
			const session = (await create.json()) as { session: { id: string } };
			const nonJson = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}`,
				{
					method: "PATCH",
					headers: { ...authHeader, "content-type": "text/plain" },
					body: "title=x",
				},
			);
			expect(nonJson.status).toBe(415);
			const emptyPatch = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}`,
				{
					method: "PATCH",
					headers: { ...authHeader, "content-type": "application/json" },
					body: "{}",
				},
			);
			expect(emptyPatch.status).toBe(400);
			const auto = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}`,
				{
					method: "PATCH",
					headers: { ...authHeader, "content-type": "application/json" },
					body: JSON.stringify({ permissionMode: "auto" }),
				},
			);
			expect(auto.status).toBe(422);
			expect(await auto.json()).toMatchObject({ error: "auto_mode_unavailable" });
			const patched = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}`,
				{
					method: "PATCH",
					headers: { ...authHeader, "content-type": "application/json" },
					body: JSON.stringify({ title: "patched" }),
				},
			);
			expect(patched.status).toBe(200);

			const forkNoBody = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/fork`,
				{ method: "POST", headers: authHeader },
			);
			expect(forkNoBody.status).toBe(201);
			const forkEmptyObject = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/fork`,
				{
					method: "POST",
					headers: { ...authHeader, "content-type": "application/json" },
					body: "{}",
				},
			);
			expect(forkEmptyObject.status).toBe(201);
		} finally {
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});
});
