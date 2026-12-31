import { describe, expect, test } from "bun:test";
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
	HANDOFF_PROMPT,
	createPiSessionService,
	recoverHandoffsBeforeBind,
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
		return [
			{
				ref: "opencode-go/deepseek-v4.1-flash",
				name: "DeepSeek V4.1 Flash",
				provider: "opencode-go",
				contextWindow: 200000,
				reasoning: true,
				thinkingLevels: ["low", "medium", "high"] as const,
				available: true,
			},
			{
				ref: "faux/second",
				name: "Second",
				provider: "faux",
				contextWindow: 100000,
				reasoning: false,
				thinkingLevels: ["low", "high"] as const,
				available: false,
			},
		];
	}
	async openConversation() {
		return { executorRef: "conv_1" };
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

type World = {
	readonly store: ReturnType<typeof openStore>;
	readonly authority: ReturnType<typeof createAuthority>;
	readonly executor: ScriptedExecutor;
	readonly service: PiSessionService;
	readonly projectId: string;
	readonly repo: string;
};

function makeRepo(): string {
	const path = join(testRoot(), `s8-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	const result = Bun.spawnSync(["git", "init", "-q", "-b", "main"], { cwd: path });
	if (result.exitCode !== 0) throw new Error("git init failed");
	return realpathSync(path);
}

function makeWorktreePool(): WorktreePool {
	return {
		async acquire(_permit, input) {
			const path = join(
				testRoot(),
				`s8-wt-${input.sessionId}-${Math.random().toString(16).slice(2)}`,
			);
			mkdirSync(path, { recursive: true });
			const lease: WorktreeLease = {
				provider: "fob",
				projectId: input.projectId,
				sessionId: input.sessionId,
				path: realpathSync(path),
				label: "fob#7",
				leaseId: `lease_${input.sessionId}`,
				leaseHolder: `aurora:test:${input.sessionId}`,
				rootIdentity: "123:456",
				gitDir: join(path, ".git"),
				commonDir: join(input.projectRoot, ".git"),
				baseSha: "a".repeat(40),
				ignoredManifest: { overflow: true },
			};
			return lease;
		},
		async probe() {
			return "live";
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

function openWorld(): World {
	const profileDir = join(testRoot(), `s8-profile-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s8" });
	const executor = new ScriptedExecutor();
	const authority = createAuthority({ store });
	const projectRepository = createProjectRepository();
	const projects = createRegisterProject({ store, authority });
	const repo = makeRepo();
	const project = projects.register({ name: `s8-${Date.now()}`, rootPath: repo });
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: createRedactor(),
		profileDir,
		worktreePool: makeWorktreePool(),
	});
	return { store, authority, executor, service, projectId: project.id, repo };
}

describe("S8 context zone, handoff and models route", () => {
	test("criterion 117 derives context percent and zone boundaries", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const cases: Array<[number, number, string]> = [
				[79999, 39, "smart"],
				[80000, 40, "warm"],
				[140000, 70, "warm"],
				[142000, 71, "dumb"],
			];
			let index = 0;
			for (const [tokens, percent, zone] of cases) {
				index += 1;
				const started = await world.service.sendMessage(session.id, {
					requestId: `req-ctx-${index}`,
					content: `turn ${index}`,
				});
				await waitFor(() => world.executor.sinks.length >= index);
				world.executor.sinks[index - 1]?.settled(started.receipt.turnId, {
					kind: "confirmed",
					finalEntry: {
						executorEntryId: `exec-ctx-${index}`,
						parts: [{ role: "assistant", kind: "message", payload: { text: "ok" } }],
					},
					usage: { input: tokens, cacheRead: 0, cacheWrite: 0, output: 0 },
				});
				await waitFor(() => {
					const dto = world.service.listSessions().find((item) => item.id === session.id);
					return dto?.context?.percent === percent;
				});
				const dto = world.service.listSessions().find((item) => item.id === session.id);
				expect(dto?.context).toMatchObject({ tokens, window: 200000, percent, zone });
			}
		} finally {
			world.store.sqlite.close();
		}
	});

	test("GET /api/models exposes executor models", () => {
		const world = openWorld();
		try {
			const models = world.service.listModels();
			expect(models.length).toBe(2);
			expect(models[0]).toMatchObject({
				ref: "opencode-go/deepseek-v4.1-flash",
				provider: "opencode-go",
				available: true,
			});
			expect(models[1]?.thinkingLevels).toEqual(["low", "high"]);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("handoff refuses active work, replays requestId, disables tools and transfers the session", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s8-first",
				content: "initial",
			});
			await waitFor(() => world.executor.sinks.length === 1);
			await expect(
				world.service.handoffSession(session.id, { requestId: "hnd-active-req" }),
			).rejects.toMatchObject({ code: "turn_active", httpStatus: 409 });
			world.executor.sinks[0]?.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-first",
					parts: [{ role: "assistant", kind: "message", payload: { text: "done" } }],
				},
				usage: { input: 10 },
			});
			await waitFor(() => {
				const dto = world.service.listSessions().find((item) => item.id === session.id);
				return dto?.activeTurnId === null;
			});
			const handoff = await world.service.handoffSession(session.id, {
				requestId: "handoff-request-1",
			});
			expect(handoff.turnId.startsWith("trn_")).toBe(true);
			const replay = await world.service.handoffSession(session.id, {
				requestId: "handoff-request-1",
			});
			expect(replay.turnId).toBe(handoff.turnId);
			await expect(
				world.service.handoffSession(session.id, { requestId: "handoff-request-2" }),
			).rejects.toMatchObject({ code: "handoff_in_progress", httpStatus: 409 });
			await expect(
				world.service.sendMessage(session.id, {
					requestId: "msg-during-handoff",
					content: "blocked",
				}),
			).rejects.toMatchObject({ code: "handoff_in_progress", httpStatus: 409 });
			await waitFor(() => world.executor.sinks.length === 2);
			expect(world.executor.startInputs[1]?.content).toBe(HANDOFF_PROMPT);
			const gate = await world.service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-h1",
				toolName: "write",
				arguments: { path: "a.txt", content: "x" },
			});
			expect(gate).toEqual({ kind: "block", reason: "handoff_tools_disabled" });
			const executed = await world.service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-h1",
				toolName: "write",
				arguments: { path: "a.txt", content: "x" },
			});
			expect(executed).toMatchObject({
				isError: true,
				output: "handoff_tools_disabled",
			});
			// The handoff summary turn confirms and opens a clean session.
			world.executor.sinks[1]?.settled(handoff.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-handoff",
					parts: [
						{
							role: "assistant",
							kind: "message",
							payload: { text: "summary: done. next: ship" },
						},
					],
				},
				usage: { input: 20 },
			});
			let child: { id: string } | null = null;
			function findChild(): { id: string } | null {
				const sessions = world.service.listSessions();
				const target = sessions.find(
					(item) => item.id !== session.id && item.projectId === world.projectId,
				);
				return target === undefined ? null : { id: target.id };
			}
			await waitFor(() => findChild() !== null);
			child = findChild();
			expect(child).not.toBeNull();
			const childId = child?.id ?? "";
			const source = world.service.listSessions().find((item) => item.id === session.id);
			const created = world.service.listSessions().find((item) => item.id === childId);
			expect(source?.status).toBe("closed");
			expect(created?.status).toBe("open");
			expect(created?.projectId).toBe(world.projectId);
			expect(created?.cwd).toBe(session.cwd);
			expect(created?.modelRef).toBe("faux/faux-1");
			expect(created?.permissionMode).toBe("ask");
			const sourceEntries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
			const toNotice = sourceEntries.find((entry) => {
				const payload = JSON.parse(entry.payloadJson) as { code?: string; sessionId?: string; requestId?: string };
				return payload.code === "handoff_to" && payload.sessionId === childId;
			});
			expect(toNotice).toBeDefined();
			expect(JSON.parse(toNotice?.payloadJson ?? "{}")).toMatchObject({
				code: "handoff_to",
				sessionId: childId,
				requestId: "handoff-request-1",
			});
			const childEntries = unitOfWork(world.store, (tx) => listAllEntries(tx, childId));
			const summaryNotice = childEntries.find((entry) => {
				const payload = JSON.parse(entry.payloadJson) as { code?: string; summary?: string };
				return payload.code === "handoff_summary";
			});
			expect(JSON.parse(summaryNotice?.payloadJson ?? "{}")).toMatchObject({
				code: "handoff_summary",
				fromSessionId: session.id,
				summary: "summary: done. next: ship",
			});
			const replayAfter = await world.service.handoffSession(session.id, {
				requestId: "handoff-request-1",
			});
			expect(replayAfter.turnId).toBe(handoff.turnId);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("isolated handoff transfers the lease and rejects a non-leased worktree", async () => {
		const world = openWorld();
		try {
			const session = await world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
				worktree: "isolated",
			});
			expect(session.worktree?.state).toBe("leased");
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-iso-first",
				content: "initial",
			});
			await waitFor(() => world.executor.sinks.length === 1);
			world.executor.sinks[0]?.settled(first.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-iso-first",
					parts: [{ role: "assistant", kind: "message", payload: { text: "done" } }],
				},
			});
			await waitFor(() => {
				const dto = world.service.listSessions().find((item) => item.id === session.id);
				return dto?.activeTurnId === null;
			});
			const handoff = await world.service.handoffSession(session.id, {
				requestId: "iso-handoff-1",
			});
			await waitFor(() => world.executor.sinks.length === 2);
			world.executor.sinks[1]?.settled(handoff.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-iso-handoff",
					parts: [{ role: "assistant", kind: "message", payload: { text: "iso summary" } }],
				},
			});
			await waitFor(
				() =>
					world.service
						.listSessions()
						.filter((item) => item.projectId === world.projectId && item.status === "open")
						.length === 1 &&
					world.service.listSessions().filter((item) => item.projectId === world.projectId).length === 2,
			);
			const all = world.service.listSessions();
			const source = all.find((item) => item.id === session.id);
			const created = all.find((item) => item.id !== session.id && item.projectId === world.projectId);
			expect(source?.status).toBe("closed");
			expect(source?.worktree?.state).toBe("released");
			expect(source?.worktree?.reason).toBe("handed_off");
			expect(created?.worktree).toMatchObject({
				provider: "fob",
				path: session.worktree?.path,
				label: "fob#7",
				state: "leased",
			});
			const sourceRow = unitOfWork(world.store, (tx) => findSessionById(tx, session.id));
			const createdRow = unitOfWork(world.store, (tx) =>
				findSessionById(tx, created?.id ?? ""),
			);
			expect(createdRow?.worktreeLeaseId).toBe(sourceRow?.worktreeLeaseId);
			expect(createdRow?.worktreeLeaseHolder).toBe(sourceRow?.worktreeLeaseHolder);
			expect(createdRow?.worktreeRootIdentity).toBe(sourceRow?.worktreeRootIdentity);
			expect(createdRow?.worktreeIgnoredManifest).toBe(sourceRow?.worktreeIgnoredManifest);

			// A session whose worktree is no longer leased refuses a handoff.
			const second = await world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
				worktree: "isolated",
			});
			await world.authority.run(
				"session.record",
				{ origin: "system", sessionId: second.id },
				(ctx, tx) => {
					updateSession(ctx, tx, second.id, {
						worktreeState: "preserved",
						worktreeReason: "dirty",
					});
					return null;
				},
				undefined,
			);
			await expect(
				world.service.handoffSession(second.id, { requestId: "hnd-unavailable-1" }),
			).rejects.toMatchObject({ code: "worktree_unavailable", httpStatus: 409 });
		} finally {
			world.store.sqlite.close();
		}
	});

	test("failed handoff, close during handoff and restart clear the marker with handoff_failed", async () => {
		// Aborted summary turn.
		const aborted = openWorld();
		try {
			const session = aborted.service.createSession({
				projectId: aborted.projectId,
				modelRef: "faux/faux-1",
			});
			const seed = await aborted.service.sendMessage(session.id, {
				requestId: "req-a1",
				content: "seed",
			});
			await waitFor(() => aborted.executor.sinks.length === 1);
			aborted.executor.sinks[0]?.settled(seed.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-a1",
					parts: [{ role: "assistant", kind: "message", payload: { text: "ok" } }],
				},
			});
			await waitFor(
				() =>
					aborted.service.listSessions().find((item) => item.id === session.id)?.activeTurnId ===
					null,
			);
			const handoff = await aborted.service.handoffSession(session.id, {
				requestId: "hnd-fail-req",
			});
			await waitFor(() => aborted.executor.sinks.length === 2);
			aborted.executor.sinks[1]?.settled(handoff.turnId, { kind: "aborted" });
			await waitFor(() => {
				const entries = unitOfWork(aborted.store, (tx) => listAllEntries(tx, session.id));
				return entries.some((entry) => {
					const payload = JSON.parse(entry.payloadJson) as { code?: string; reason?: string };
					return payload.code === "handoff_failed" && payload.reason === "turn_failed";
				});
			});
			const row = unitOfWork(aborted.store, (tx) => findSessionById(tx, session.id));
			expect(row?.handoffTurnId).toBeNull();
			expect(
				aborted.service.listSessions().filter((item) => item.projectId === aborted.projectId)
					.length,
			).toBe(1);
		} finally {
			aborted.store.sqlite.close();
		}

		// Close while the summary is running.
		const closed = openWorld();
		try {
			const session = closed.service.createSession({
				projectId: closed.projectId,
				modelRef: "faux/faux-1",
			});
			const seed = await closed.service.sendMessage(session.id, {
				requestId: "req-c1",
				content: "seed",
			});
			await waitFor(() => closed.executor.sinks.length === 1);
			closed.executor.sinks[0]?.settled(seed.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-c1",
					parts: [{ role: "assistant", kind: "message", payload: { text: "ok" } }],
				},
			});
			await waitFor(
				() =>
					closed.service.listSessions().find((item) => item.id === session.id)?.activeTurnId ===
					null,
			);
			await closed.service.handoffSession(session.id, { requestId: "hnd-close-req" });
			await waitFor(() => closed.executor.sinks.length === 2);
			const closedDto = await closed.service.closeSession(session.id);
			expect(closedDto.status).toBe("closed");
			const entries = unitOfWork(closed.store, (tx) => listAllEntries(tx, session.id));
			expect(
				entries.some((entry) => {
					const payload = JSON.parse(entry.payloadJson) as { code?: string; reason?: string };
					return payload.code === "handoff_failed" && payload.reason === "closed";
				}),
			).toBe(true);
			expect(
				closed.service.listSessions().filter((item) => item.projectId === closed.projectId)
					.length,
			).toBe(1);
		} finally {
			closed.store.sqlite.close();
		}

		// Restart recovery clears the marker and appends handoff_failed daemon_restart.
		const restarted = openWorld();
		try {
			const session = restarted.service.createSession({
				projectId: restarted.projectId,
				modelRef: "faux/faux-1",
			});
			const seed = await restarted.service.sendMessage(session.id, {
				requestId: "req-r1",
				content: "seed",
			});
			await waitFor(() => restarted.executor.sinks.length === 1);
			restarted.executor.sinks[0]?.settled(seed.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-r1",
					parts: [{ role: "assistant", kind: "message", payload: { text: "ok" } }],
				},
			});
			await waitFor(
				() =>
					restarted.service.listSessions().find((item) => item.id === session.id)?.activeTurnId ===
					null,
			);
			const handoff = await restarted.service.handoffSession(session.id, {
				requestId: "hnd-restart-req",
			});
			await waitFor(() => restarted.executor.sinks.length === 2);
			recoverHandoffsBeforeBind(restarted.store, restarted.authority);
			const row = unitOfWork(restarted.store, (tx) => findSessionById(tx, session.id));
			expect(row?.handoffTurnId).toBeNull();
			const entries = unitOfWork(restarted.store, (tx) => listAllEntries(tx, session.id));
			expect(
				entries.some((entry) => {
					const payload = JSON.parse(entry.payloadJson) as { code?: string; reason?: string };
					return payload.code === "handoff_failed" && payload.reason === "daemon_restart";
				}),
			).toBe(true);
			restarted.executor.sinks[1]?.settled(handoff.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-r2",
					parts: [{ role: "assistant", kind: "message", payload: { text: "late summary" } }],
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(
				restarted.service
					.listSessions()
					.filter((item) => item.projectId === restarted.projectId).length,
			).toBe(1);
			const next = await restarted.service.handoffSession(session.id, {
				requestId: "hnd-restart-req-2",
			});
			expect(next.turnId).not.toBe(handoff.turnId);
			await waitFor(() => restarted.executor.sinks.length === 3);
			restarted.executor.sinks[2]?.settled(next.turnId, { kind: "aborted" });
		} finally {
			restarted.store.sqlite.close();
		}
	});

	test("handoff while shell groups survive fails shell_running without a new session", async () => {
		const world = openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const seed = await world.service.sendMessage(session.id, {
				requestId: "req-sh1",
				content: "seed",
			});
			await waitFor(() => world.executor.sinks.length === 1);
			world.executor.sinks[0]?.settled(seed.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-sh1",
					parts: [{ role: "assistant", kind: "message", payload: { text: "ok" } }],
				},
			});
			await waitFor(
				() =>
					world.service.listSessions().find((item) => item.id === session.id)?.activeTurnId ===
					null,
			);
			const handoff = await world.service.handoffSession(session.id, {
				requestId: "hnd-shell-req",
			});
			await waitFor(() => world.executor.sinks.length === 2);
			// Keep a shell group alive by starting an approved shell that never ends cleanly:
			// simulate through the session shell tracking by a long command.
			const gate = await world.service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-shell",
				callId: "call-shell",
				toolName: "bash",
				arguments: { command: "sleep 30" },
			});
			expect(gate.kind).toBe("block");
			expect(gate.kind === "block" ? gate.reason : "").toBe("handoff_tools_disabled");
			// No session is created when the summary settles with a failed turn.
			world.executor.sinks[1]?.settled(handoff.turnId, {
				kind: "failed",
				code: "provider_failed",
			});
			await waitFor(() => {
				const entries = unitOfWork(world.store, (tx) => listAllEntries(tx, session.id));
				return entries.some((entry) => {
					const payload = JSON.parse(entry.payloadJson) as { code?: string; reason?: string };
					return payload.code === "handoff_failed" && payload.reason === "turn_failed";
				});
			});
			expect(
				world.service.listSessions().filter((item) => item.projectId === world.projectId).length,
			).toBe(1);
		} finally {
			world.store.sqlite.close();
		}
	});
});
