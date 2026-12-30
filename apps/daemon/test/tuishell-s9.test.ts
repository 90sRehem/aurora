import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { composedMigrations } from "../src/app/compose";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import {
	findSessionById,
	listAllEntries,
	updateSession,
} from "../src/entities/session";
import { createRegisterProject } from "../src/features/register-project";
import {
	createPiSessionService,
	type PiSessionService,
} from "../src/features/pi-session";
import type { WorktreeLease, WorktreePool } from "../src/shared/adapters";
import type {
	ProviderExecutor,
	StartTurnInput,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { openStore, runMigrations, unitOfWork } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	readonly sinks: TurnSink[] = [];
	readonly startInputs: StartTurnInput[] = [];
	#conversation = 0;
	generation(): string {
		return "scripted:1";
	}
	async ready(): Promise<void> {}
	async preflight() {
		return { ok: true as const };
	}
	modelInfo(modelRef: string) {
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
	async openConversation() {
		this.#conversation += 1;
		return { executorRef: `conv_${this.#conversation}` };
	}
	async startTurn(input: StartTurnInput, sink: TurnSink) {
		this.startInputs.push(input);
		this.sinks.push(sink);
		return "accepted" as const;
	}
	async abort() {}
	async resolveToolGate() {
		return "delivered" as const;
	}
	async fork() {
		return { executorRef: "conv_fork" };
	}
	async reconcile() {
		return [];
	}
	async close() {}
}

type ProbeMode = "live" | "gone" | "error";

function makeRepo(): string {
	const path = join(testRoot(), `s9-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	const result = Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: path });
	if (result.exitCode !== 0) throw new Error("git init failed");
	return realpathSync(path);
}

function makeWorktreePool(probeRef: { mode: ProbeMode }): WorktreePool {
	return {
		async acquire(_permit, input) {
			const path = join(
				testRoot(),
				`s9-wt-${input.sessionId}-${Math.random().toString(16).slice(2)}`,
			);
			mkdirSync(path, { recursive: true });
			const lease: WorktreeLease = {
				provider: "fob",
				projectId: input.projectId,
				sessionId: input.sessionId,
				path: realpathSync(path),
				label: "fob#9",
				leaseId: `lease_${input.sessionId}`,
				leaseHolder: `aurora:test:${input.sessionId}`,
				rootIdentity: "1:2",
				gitDir: join(path, ".git"),
				commonDir: join(input.projectRoot, ".git"),
				baseSha: "a".repeat(40),
				ignoredManifest: { entries: [] },
			};
			return lease;
		},
		async probe() {
			return probeRef.mode;
		},
		async release() {
			return { kind: "released", reason: "released" };
		},
		async inspectRelease() {
			return { kind: "ready" };
		},
		async inspectDiscard() {
			return { kind: "ready" };
		},
		async discard() {
			return { kind: "released", reason: "discarded" };
		},
		async reconcile() {
			return [];
		},
	};
}

type World = {
	readonly store: ReturnType<typeof openStore>;
	readonly authority: ReturnType<typeof createAuthority>;
	readonly executor: ScriptedExecutor;
	readonly service: PiSessionService;
	readonly projectId: string;
	readonly repo: string;
	readonly probe: { mode: ProbeMode };
	readonly clock: { ms: number };
};

function openWorld(): World {
	const profileDir = join(testRoot(), `s9-profile-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s9" });
	const clock = { ms: Date.parse("2026-12-30T12:00:00.000Z") };
	const executor = new ScriptedExecutor();
	const authority = createAuthority({ store, now: () => new Date(clock.ms) });
	const projectRepository = createProjectRepository();
	const projects = createRegisterProject({ store, authority });
	const repo = makeRepo();
	const project = projects.register({ name: `s9-${Date.now()}`, rootPath: repo });
	const probe: { mode: ProbeMode } = { mode: "live" };
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: createRedactor(),
		profileDir,
		worktreePool: makeWorktreePool(probe),
		now: () => new Date(clock.ms),
	});
	return { store, authority, executor, service, projectId: project.id, repo, probe, clock };
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

async function startRunningTurn(
	world: World,
	sessionId: string,
	content = "hello",
): Promise<string> {
	const sent = await world.service.sendMessage(sessionId, {
		requestId: `req-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		content,
	});
	await waitFor(() => world.executor.sinks.length > 0);
	return sent.receipt.turnId;
}

async function suggest(
	world: World,
	command: string,
	explanation?: string,
	sessionId?: string,
): Promise<{ gate: Awaited<ReturnType<PiSessionService["toolGate"]>>; executed: Awaited<ReturnType<PiSessionService["toolExecute"]>> }> {
	const args: Record<string, unknown> = { command };
	if (explanation !== undefined) args.explanation = explanation;
	const conversationRef =
		sessionId === undefined
			? "conv_1"
			: (unitOfWork(world.store, (tx) => findSessionById(tx, sessionId))?.executorRef ?? "conv_1");
	const callId = `call-${Math.random().toString(16).slice(2)}`;
	const gate = await world.service.toolGate({
		conversationRef,
		taskRef: "task-1",
		callId,
		toolName: "suggest_command",
		arguments: args,
	});
	const executed = await world.service.toolExecute({
		conversationRef,
		taskRef: "task-1",
		callId,
		toolName: "suggest_command",
		arguments: args,
	});
	return { gate, executed };
}

async function createRunYourselfEntry(
	world: World,
	command = "bun test",
): Promise<{ sessionId: string; seq: number; turnId: string }> {
	const session = await Promise.resolve(
		world.service.createSession({ projectId: world.projectId, modelRef: "faux/faux-1" }),
	);
	const turnId = await startRunningTurn(world, session.id);
	const { gate, executed } = await suggest(world, command, undefined, session.id);
	expect(gate.kind).toBe("allow");
	expect(executed).toEqual({ output: "ok" });
	const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
	const card = entries.find((entry) => entry.kind === "run_yourself");
	expect(card).toBeDefined();
	return { sessionId: session.id, seq: card?.seq ?? 0, turnId };
}

describe("S9 run-yourself tool, audit rows and routes", () => {
	test("suggest_command validates, redacts explanation and caps at three per turn", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			await startRunningTurn(world, session.id);
			const valid = await suggest(world, "bun test", "run token=supersecret123");
			expect(valid.gate.kind).toBe("allow");
			expect(valid.executed).toEqual({ output: "ok" });
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			const card = entries.find((entry) => entry.kind === "run_yourself");
			const payload = JSON.parse(card?.payloadJson ?? "{}") as {
				command?: string;
				explanation?: string;
			};
			expect(payload.command).toBe("bun test");
			expect(payload.explanation).not.toContain("supersecret123");

			const invalidCommands = [
				"echo a\necho b",
				"echo\ta",
				"echo\u0000x",
				"echo\u200Bx",
				"echo\u2028x",
				"echo\u2029x",
				"echo\uFEFFx",
				"a".repeat(2001),
			];
			for (const command of invalidCommands) {
				const result = await suggest(world, command);
				expect(result.gate).toEqual({ kind: "block", reason: "invalid_command" });
				expect(result.executed).toEqual({ output: "invalid_command", isError: true });
			}
			const invalidExplanation = await suggest(world, "bun test", "bad\nexplanation");
			expect(invalidExplanation.gate).toEqual({ kind: "block", reason: "invalid_command" });
			const redacted = await suggest(world, "echo password=hunter2");
			expect(redacted.gate).toEqual({ kind: "block", reason: "suggest_redacted" });
			expect(redacted.executed).toEqual({ output: "suggest_redacted", isError: true });

			expect((await suggest(world, "bun test")).executed).toEqual({ output: "ok" });
			expect((await suggest(world, "bun test")).executed).toEqual({ output: "ok" });
			const fourth = await suggest(world, "bun test");
			expect(fourth.gate).toEqual({ kind: "block", reason: "suggest_limit" });
			expect(fourth.executed).toEqual({ output: "suggest_limit", isError: true });
			const count = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id)).filter(
				(entry) => entry.kind === "run_yourself",
			).length;
			expect(count).toBe(3);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("suggest_command is available to standalone sessions as well", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({
				cwd: world.repo,
				modelRef: "faux/faux-1",
			});
			await startRunningTurn(world, session.id);
			const result = await suggest(world, "git status", "show state");
			expect(result.gate).toEqual({ kind: "allow" });
			expect(result.executed).toEqual({ output: "ok" });
			const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			expect(entries.some((entry) => entry.kind === "run_yourself")).toBe(true);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("run-yourself reserves an audit row, enforces digests/ownership and settles the result", async () => {
		const world = openWorld();
		try {
			const card = await createRunYourselfEntry(world, "echo ok");
			const digest = sha256("echo ok");
			await expect(
				world.service.runYourself(card.sessionId, {
					requestId: "ryr-request-1",
					seq: card.seq - 1,
					commandSha256: digest,
					root: world.repo,
				}),
			).rejects.toMatchObject({ code: "entry_not_found", httpStatus: 404 });
			await expect(
				world.service.runYourself(card.sessionId, {
					requestId: "ryr-request-1",
					seq: card.seq,
					commandSha256: sha256("other"),
					root: world.repo,
				}),
			).rejects.toMatchObject({ code: "run_yourself_digest_mismatch", httpStatus: 409 });
			await expect(
				world.service.runYourself(card.sessionId, {
					requestId: "ryr-request-1",
					seq: card.seq,
					commandSha256: digest,
					root: "/tmp/other-root",
				}),
			).rejects.toMatchObject({ code: "run_yourself_digest_mismatch", httpStatus: 409 });
			const reserved = await world.service.runYourself(card.sessionId, {
				requestId: "ryr-request-1",
				seq: card.seq,
				commandSha256: digest,
				root: world.repo,
			});
			expect(reserved.command).toBe("echo ok");
			expect(reserved.root).toBe(world.repo);
			const audit = world.authority.listEffects().find((row) => row.action === "owner.run_yourself");
			expect(audit?.outcome).toBe("reserved");
			expect(audit?.target).toBe(`run_yourself:${card.sessionId}:${card.seq}:${digest}`);
			const other = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			await expect(
				world.service.runYourselfResult(other.id, reserved.operationId, { exitCode: 0 }),
			).rejects.toMatchObject({ code: "operation_not_found", httpStatus: 404 });
			const settled = await world.service.runYourselfResult(
				card.sessionId,
				reserved.operationId,
				{ exitCode: 0 },
			);
			expect(settled).toEqual({ outcome: "completed" });
			const row = world.authority.findEffect(reserved.operationId);
			expect(row?.outcome).toBe("completed");
			const reason = JSON.parse(row?.reason ?? "{}") as {
				root?: string;
				commandSha256?: string;
				startedAt?: string;
				finishedAt?: string;
				exitCode?: number;
			};
			expect(reason).toMatchObject({
				root: world.repo,
				commandSha256: digest,
				exitCode: 0,
			});
			expect(typeof reason.startedAt).toBe("string");
			expect(typeof reason.finishedAt).toBe("string");
			await expect(
				world.service.runYourselfResult(card.sessionId, reserved.operationId, { exitCode: 1 }),
			).rejects.toMatchObject({ code: "operation_settled", httpStatus: 409 });

			// A failed exit code settles as failed.
			const failedReserved = await world.service.runYourself(card.sessionId, {
				requestId: "ryr-request-2",
				seq: card.seq,
				commandSha256: digest,
				root: world.repo,
			});
			expect(
				await world.service.runYourselfResult(card.sessionId, failedReserved.operationId, {
					exitCode: 2,
				}),
			).toEqual({ outcome: "failed" });
		} finally {
			world.store.sqlite.close();
		}
	});

	test("run-yourself refuses a closed session, ages reserved rows and maps worktree failures", async () => {
		const closedWorld = openWorld();
		try {
			const card = await createRunYourselfEntry(closedWorld);
			await closedWorld.service.closeSession(card.sessionId);
			await expect(
				closedWorld.service.runYourself(card.sessionId, {
					requestId: "ryr-closed-1",
					seq: card.seq,
					commandSha256: sha256("bun test"),
					root: closedWorld.repo,
				}),
			).rejects.toMatchObject({ code: "session_closed", httpStatus: 409 });
		} finally {
			closedWorld.store.sqlite.close();
		}

		const aged = openWorld();
		try {
			const card = await createRunYourselfEntry(aged, "echo aged");
			const reserved = await aged.service.runYourself(card.sessionId, {
				requestId: "ryr-aged-1",
				seq: card.seq,
				commandSha256: sha256("echo aged"),
				root: aged.repo,
			});
			aged.clock.ms += 60 * 60 * 1000 + 1;
			expect(aged.authority.ageReserved(60 * 60 * 1000)).toBeGreaterThanOrEqual(1);
			const row = aged.authority.findEffect(reserved.operationId);
			expect(row?.outcome).toBe("unknown");
			expect(row?.reason).toBe("reserved_expired");
			await expect(
				aged.service.runYourselfResult(card.sessionId, reserved.operationId, { exitCode: 0 }),
			).rejects.toMatchObject({ code: "operation_settled", httpStatus: 409 });
		} finally {
			aged.store.sqlite.close();
		}

		const worktree = openWorld();
		try {
			const session = await worktree.service.createSession({
				projectId: worktree.projectId,
				modelRef: "faux/faux-1",
				worktree: "isolated",
			});
			await startRunningTurn(worktree, session.id);
			const { executed } = await suggest(worktree, "bun test", undefined, session.id);
			expect(executed).toEqual({ output: "ok" });
			const card = unitOfWork(worktree.store, (tx) => listAllEntries(tx, session.id)).find(
				(entry) => entry.kind === "run_yourself",
			);
			worktree.probe.mode = "gone";
			await expect(
				worktree.service.runYourself(session.id, {
					requestId: "ryr-wt-lost-1",
					seq: card?.seq ?? 0,
					commandSha256: sha256("bun test"),
					root: session.worktree?.path ?? "",
				}),
			).rejects.toMatchObject({ code: "worktree_lost", httpStatus: 409 });
			const lost = unitOfWork(worktree.store, (tx) => findSessionById(tx, session.id));
			expect(lost?.worktreeState).toBe("lost");

			const preserved = await worktree.service.createSession({
				projectId: worktree.projectId,
				modelRef: "faux/faux-1",
				worktree: "isolated",
			});
			worktree.probe.mode = "live";
			await startRunningTurn(worktree, preserved.id);
			const suggested = await suggest(worktree, "bun test", undefined, preserved.id);
			expect(suggested.executed).toEqual({ output: "ok" });
			const preservedCard = unitOfWork(worktree.store, (tx) =>
				listAllEntries(tx, preserved.id),
			).find((entry) => entry.kind === "run_yourself");
			await worktree.authority.run(
				"session.record",
				{ origin: "system", sessionId: preserved.id },
				(ctx, tx) => {
					updateSession(ctx, tx, preserved.id, {
						worktreeState: "preserved",
						worktreeReason: "dirty",
					});
					return null;
				},
				undefined,
			);
			await expect(
				worktree.service.runYourself(preserved.id, {
					requestId: "ryr-wt-preserved-1",
					seq: preservedCard?.seq ?? 0,
					commandSha256: sha256("bun test"),
					root: preserved.worktree?.path ?? "",
				}),
			).rejects.toMatchObject({ code: "root_unavailable", httpStatus: 409 });
		} finally {
			worktree.store.sqlite.close();
		}
	});
});
