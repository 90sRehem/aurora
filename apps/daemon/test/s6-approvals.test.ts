import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { composedMigrations } from "../src/app/compose";
import { createAuthority, type Authority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { findSessionById, findTurnById, insertTurn } from "../src/entities/session";
import {
	createApprovalOwners,
	findApprovalById,
	insertApproval,
	type ApprovalRecord,
} from "../src/entities/approval";
import { createApprovalQueueService, type ApprovalQueueService } from "../src/features/approval-queue";
import { createGrantAuthority } from "../src/features/grant-authority";
import {
	createPiSessionService,
	recoverApprovalsBeforeBind,
	type PiSessionService,
} from "../src/features/pi-session";
import { createRegisterProject } from "../src/features/register-project";
import { createPiAuthFileStore, createPiDurableExecutor } from "../src/shared/provider-executor";
import type { ProviderExecutor } from "../src/shared/provider-executor";
import { createRedactor, type Redactor } from "../src/shared/redaction";
import { workspaceTarget } from "../src/shared/effect-context";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

const CANARY = "CANARY_SECRET_VALUE_123";

function makeRepo(): string {
	const path = join(testRoot(), `s6-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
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

type World = {
	readonly store: Store;
	readonly authority: Authority;
	readonly service: PiSessionService;
	readonly approvals: ApprovalQueueService;
	readonly driver: ProviderExecutor;
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly redactor: Redactor;
	readonly repo: string;
	readonly projectId: string;
	readonly profileDir: string;
	readonly deliverCalls: { count: number };
	readonly abortCalls: { count: number };
	readonly logs: string[];
};

async function openWorld(options: {
	readonly faux: ReturnType<typeof fauxProvider>;
	readonly auth?: unknown;
	readonly ownerDeliver?: () => Promise<"delivered" | "failed">;
}): Promise<World> {
	const profileDir = join(testRoot(), `s6-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const authPath = join(profileDir, "auth.json");
	writeFileSync(authPath, JSON.stringify(options.auth ?? { faux: { type: "api_key", key: "CANARY_FAKE_KEY_123456" } }), { mode: 0o600 });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s6" });
	const redactor = createRedactor([CANARY]);
	let executorRef: ProviderExecutor | null = null;
	const deliverCalls = { count: 0 };
	const abortCalls = { count: 0 };
	const logs: string[] = [];
	let serviceRef: PiSessionService | null = null;
	const runtime = {
		async gate(request: Parameters<PiSessionService["toolGate"]>[0]) {
			if (serviceRef === null) return { kind: "block" as const, reason: "executor_unavailable" };
			return serviceRef.toolGate(request);
		},
		async execute(request: Parameters<PiSessionService["toolExecute"]>[0]) {
			if (serviceRef === null) return { output: "executor_unavailable", isError: true };
			return serviceRef.toolExecute(request);
		},
	};
	const driver = createPiDurableExecutor({
		profileDir,
		redactor,
		credentials: createPiAuthFileStore({ path: authPath, redactor }),
		registerProviders: (models) => {
			models.setProvider(options.faux.provider);
		},
		toolRuntime: () => runtime,
		logger: (line) => {
			logs.push(line);
		},
	});
	const rawAbort = driver.abort.bind(driver);
	driver.abort = async (ref: string) => {
		abortCalls.count += 1;
		await rawAbort(ref);
	};
	executorRef = driver;
	const projectRepository = createProjectRepository();
	const effectEligibility = {
		isEligible(query: { sessionId: string | null; turnId: string | null; generation: string | null }) {
			if (query.sessionId === null || query.turnId === null || query.generation === null) return false;
			if (executorRef === null || query.generation !== executorRef.generation()) return false;
			return unitOfWork(store, (tx) => {
				const session = findSessionById(tx, query.sessionId ?? "");
				if (session === null || session.status !== "open") return false;
				const turn = findTurnById(tx, query.turnId ?? "");
				return turn !== null && turn.status === "running";
			});
		},
	};
	const authority = createAuthority({ store, effectEligibility });
	const projectService = createRegisterProject({ store, authority });
	const repo = makeRepo();
	const project = projectService.register({ name: `s6-project-${Date.now()}`, rootPath: repo });
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor: driver,
		redaction: redactor,
		logger: (line) => {
			logs.push(line);
		},
	});
	serviceRef = service;
	const owners = createApprovalOwners();
	owners.register("session", {
		async deliver(approval, decision) {
			deliverCalls.count += 1;
			if (options.ownerDeliver !== undefined) {
				return options.ownerDeliver();
			}
			return service.deliverApproval(approval, decision);
		},
		onDeliveryFailed(approval, outerTx) {
			service.markApprovalDeliveryFailed(approval, outerTx);
		},
	});
	const approvals = createApprovalQueueService({
		store,
		authority,
		owners,
		redaction: redactor,
		hub: service.hub,
		effectEligibility,
	});
	await driver.ready(new AbortController().signal);
	return {
		store,
		authority,
		service,
		approvals,
		driver,
		faux: options.faux,
		redactor,
		repo,
		projectId: project.id,
		profileDir,
		deliverCalls,
		abortCalls,
		logs,
	};
}

async function waitTurnTerminal(store: Store, turnId: string, timeoutMs = 5000): Promise<string> {
	await waitFor(() => {
		const turn = unitOfWork(store, (tx) => findTurnById(tx, turnId));
		return turn !== null && (turn.status === "confirmed" || turn.status === "interrupted" || turn.status === "refused");
	}, timeoutMs, 20);
	const turn = unitOfWork(store, (tx) => findTurnById(tx, turnId));
	return turn?.status ?? "";
}

describe("S6 approval-gated tools", () => {
	test("a write tool parks, previews a unified diff, and approval writes exactly that call", async () => {
		const faux = fauxProvider({
			models: [{ id: "faux-1", name: "Faux 1", reasoning: true }],
		});
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "note.txt", content: "hello from model" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("done writing"),
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const events: string[] = [];
			world.service.hub.subscribe("approvals", (event) => {
				events.push(event.event);
			});
			const send = await world.service.sendMessage(session.id, {
				requestId: "req-s6-write-01",
				content: "write note.txt",
			});
			expect(send.status).toBe(202);
			await waitFor(
				() => world.approvals.listApprovals("pending").pendingCount === 1,
				5000,
				20,
			);
			// A session_default read grant was minted when the conversation opened.
			const readGrant = world.store.sqlite
				.query("SELECT provenance, scope, capability FROM auth_grant WHERE session_id = ? AND provenance = 'session_default';")
				.get(session.id) as { provenance: string; scope: string; capability: string };
			expect(readGrant).toEqual({ provenance: "session_default", scope: "session", capability: "read" });
			const pending = world.approvals.listApprovals("pending");
			const approval = pending.approvals[0];
			expect(approval).toMatchObject({
				kind: "tool_permission",
				sourceType: "session",
				sourceId: session.id,
				inspectable: true,
				status: "pending",
				isolation: "workspace",
			});
			expect(approval?.preview).toContain("--- a/note.txt");
			expect(approval?.preview).toContain("+hello from model");
			expect(events).toContain("approval_created");
			expect(existsSync(join(world.repo, "note.txt"))).toBe(false);

			const resolved = world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" });
			expect(resolved.status).toBe("approved");
			expect(resolved.resolutionAction).toBe("approve");
			expect(events).toContain("approval_resolved");
			const status = await waitTurnTerminal(world.store, send.receipt.turnId);
			expect(status).toBe("confirmed");
			expect(readFileSync(join(world.repo, "note.txt"), "utf8")).toBe("hello from model");
			expect(faux.state.callCount).toBe(2);
			const stored = unitOfWork(world.store, (tx) => findApprovalById(tx, approval?.id ?? ""));
			expect(stored?.resolutionGrantId).not.toBeNull();
			const grant = world.store.sqlite
				.query("SELECT scope, provenance, bound_approval_id, bound_target, spent_at FROM auth_grant WHERE id = ?;")
				.get(stored?.resolutionGrantId ?? "") as {
				scope: string;
				provenance: string;
				bound_approval_id: string;
				bound_target: string;
				spent_at: string | null;
			};
			expect(grant).toMatchObject({
				scope: "once",
				provenance: "approval",
				bound_approval_id: approval?.id,
				bound_target: `workspace:${world.projectId}:note.txt`,
			});
			expect(grant.spent_at).not.toBeNull();
			const auditActions = world.store.sqlite
				.query("SELECT action FROM effect_audit WHERE action IN ('approval.create','approval.resolve','repo.write');")
				.all() as Array<{ action: string }>;
			expect(auditActions.map((row) => row.action)).toEqual(
				expect.arrayContaining(["approval.create", "approval.resolve", "repo.write"]),
			);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("deny and reply do not run the call, require a reply note, and carry the message back", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "blocked.txt", content: "no" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("understood"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "replied.txt", content: "no" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("after reply"),
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s6-deny-001",
				content: "try write",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const firstApproval = world.approvals.listApprovals("pending").approvals[0];
			const denied = world.approvals.resolveApproval(firstApproval?.id ?? "", { digest: firstApproval?.digest ?? "",
				action: "deny",
				note: "not now",
			});
			expect(denied.status).toBe("denied");
			expect(denied.resolutionNote).toBe("not now");
			expect(await waitTurnTerminal(world.store, first.receipt.turnId)).toBe("confirmed");
			expect(existsSync(join(world.repo, "blocked.txt"))).toBe(false);

			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s6-reply-01",
				content: "try write again",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const secondApproval = world.approvals.listApprovals("pending").approvals[0];
			expect(() =>
				world.approvals.resolveApproval(secondApproval?.id ?? "", { digest: secondApproval?.digest ?? "", action: "reply" }),
			).toThrow("A reply requires a note");
			const replied = world.approvals.resolveApproval(secondApproval?.id ?? "", { digest: secondApproval?.digest ?? "",
				action: "reply",
				note: "use a new path",
			});
			expect(replied.status).toBe("replied");
			expect(await waitTurnTerminal(world.store, second.receipt.turnId)).toBe("confirmed");
			expect(existsSync(join(world.repo, "replied.txt"))).toBe(false);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("a preview changed by redaction is not inspectable and cannot be approved", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "secret.txt", content: `value ${CANARY}` })],
					{ stopReason: "toolUse" },
				),
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			await world.service.sendMessage(session.id, {
				requestId: "req-s6-inspect-1",
				content: "write secret",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const approval = world.approvals.listApprovals("pending").approvals[0];
			expect(approval?.inspectable).toBe(false);
			expect(approval?.preview).toContain("redaction");
			expect(() =>
				world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" }),
			).toThrow("cannot be inspected");
			expect(world.approvals.listApprovals("pending").approvals[0]?.status).toBe("pending");
			const denied = world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "deny" });
			expect(denied.status).toBe("denied");
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});
	test("two parallel identical write calls each park and approving one runs only that call", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[
						fauxToolCall("write", { path: "same.txt", content: "A" }),
						fauxToolCall("write", { path: "same.txt", content: "B" }),
					],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("finished"),
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({ projectId: world.projectId, modelRef: "faux/faux-1" });
			const send = await world.service.sendMessage(session.id, {
				requestId: "req-s6-parallel1",
				content: "two writes",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 2, 5000, 20);
			const pending = world.approvals.listApprovals("pending").approvals;
			const approvalA = pending.find((approval) => approval.preview.includes("+A"));
			const approvalB = pending.find((approval) => approval.preview.includes("+B"));
			expect(approvalA?.id).toBeDefined();
			expect(approvalB?.id).toBeDefined();
			expect(approvalA?.id).not.toBe(approvalB?.id);
			// Re-running the gate with the memoized approval reuses it.
			const serviceApproval = world.service.toolGate({
				conversationRef: String(
					(world.store.sqlite
						.query("SELECT executor_ref FROM session WHERE id = ?;")
						.get(session.id) as { executor_ref: string }).executor_ref,
				),
				taskRef: "unused",
				callId: "c",
				toolName: "write",
				arguments: { path: "same.txt", content: "A" },
				existingApprovalId: approvalA?.id,
			});
			await expect(serviceApproval).resolves.toMatchObject({ kind: "block" });
			world.approvals.resolveApproval(approvalA?.id ?? "", { digest: approvalA?.digest ?? "", action: "approve" });
			await waitFor(() => existsSync(join(world.repo, "same.txt")), 5000, 20);
			expect(readFileSync(join(world.repo, "same.txt"), "utf8")).toBe("A");
			expect(world.approvals.listApprovals("pending").approvals.map((approval) => approval.id)).toContain(
				approvalB?.id ?? "",
			);
			expect(world.approvals.listApprovals("pending").pendingCount).toBe(1);
			world.approvals.resolveApproval(approvalB?.id ?? "", { digest: approvalB?.digest ?? "", action: "deny" });
			expect(await waitTurnTerminal(world.store, send.receipt.turnId)).toBe("confirmed");
			expect(readFileSync(join(world.repo, "same.txt"), "utf8")).toBe("A");
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("twenty concurrent resolutions have one winner with one grant, audit row and delivery", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({ cwd: testRoot() });
			const approvalId = "apr_concurrent_1";
			const now = new Date().toISOString();
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId, sessionId: session.id },
				(ctx, tx) => {
					const record: ApprovalRecord = {
						id: approvalId,
						kind: "factory_gate",
						sourceType: "factory_run",
						sourceId: "run_1",
						sourceTurnId: null,
						title: "gate",
						prompt: "gate?",
						optionsJson: null,
						contextJson: JSON.stringify({
							turnId: null,
							callId: "c",
							tool: "read",
							capability: "read",
							target: "workspace:none:x",
							preview: "Read x",
							isolation: "workspace",
						}),
						actionDigest: "digest",
						inspectable: true,
						executorGeneration: null,
						executorConversationRef: null,
						executorTaskRef: null,
						gateKey: null,
						status: "pending",
						resolutionAction: null,
						resolutionNote: null,
						resolutionGrantId: null,
						deliveryState: "none",
						deliveryAttempts: 0,
						rev: 1,
						resolvedAt: null,
						createdAt: now,
					};
					insertApproval(ctx, tx, record);
				},
				undefined,
			);
			let deliveries = 0;
			const owners = createApprovalOwners();
			owners.register("factory_run", {
				async deliver() {
					deliveries += 1;
					return "delivered";
				},
			});
			const queue = createApprovalQueueService({
				store: world.store,
				authority: world.authority,
				owners,
				redaction: world.redactor,
			});
			const baselineAudit = (
				world.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit;").get() as { count: number }
			).count;
			const results = await Promise.all(
				Array.from({ length: 20 }, () =>
					Promise.resolve().then(() => {
						try {
							return { ok: true as const, approval: queue.resolveApproval(approvalId, { digest: "digest", action: "deny", note: "no" }) };
						} catch (error) {
							return { ok: false as const, error };
						}
					}),
				),
			);
			const winners = results.filter((result) => result.ok);
			const losers = results.filter((result) => !result.ok);
			expect(winners.length).toBe(1);
			expect(losers.length).toBe(19);
			for (const loser of losers) {
				expect(loser.ok === false ? loser.error : null).toMatchObject({
					code: "approval_already_resolved",
					httpStatus: 409,
					details: { currentStatus: "denied" },
				});
			}
			const auditCount = world.store.sqlite
				.query("SELECT COUNT(*) AS count FROM effect_audit WHERE action = 'approval.resolve';")
				.get() as { count: number };
			expect(auditCount.count).toBe(1);
			const totalAudit = world.store.sqlite
				.query("SELECT COUNT(*) AS count FROM effect_audit;")
				.get() as { count: number };
			expect(totalAudit.count).toBe(baselineAudit + 2);
			await sleep(20);
			expect(deliveries).toBe(1);
			const grantCount = world.store.sqlite
				.query("SELECT COUNT(*) AS count FROM auth_grant;")
				.get() as { count: number };
			expect(grantCount.count).toBe(0);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("a bound once grant authorizes only its own approval call and never falls back", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const grantService = createGrantAuthority({
				store: world.store,
				projectRepository: createProjectRepository(),
				authority: world.authority,
			});
			grantService.create({
				requestId: "req-s6-always-01",
				scope: "always",
				capability: "edit",
				projectId: world.projectId,
			});
			const plainAuthority = createAuthority({ store: world.store });
			// Use a direct store-backed authority without the session eligibility port.
			const target = workspaceTarget(world.projectId, "a.txt");
			const grant = unitOfWork(world.store, (tx) =>
				plainAuthority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: session.id,
					capability: "edit",
					scope: "once",
					provenance: "approval",
					boundApprovalId: "apr_phase_1",
					boundTarget: target,
				}),
			);
			const input = {
				origin: "session" as const,
				projectId: world.projectId,
				sessionId: session.id,
				turnId: "trn_x",
				generation: "gen",
				target: "a.txt",
				path: "a.txt",
			};
			await expect(
				plainAuthority.runExternal(
					"repo.write",
					{ ...input, approvalId: "apr_wrong" },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "bound_grant_missing" });
			const result = await plainAuthority.runExternal(
				"repo.write",
				{ ...input, approvalId: "apr_phase_1" },
				async () => "yes",
			);
			expect(result).toBe("yes");
			const spent = plainAuthority.grants.findById(
				unitOfWork(world.store, (tx) => tx) as never,
				grant.id,
			);
			expect(spent?.spentAt).not.toBeNull();
			await expect(
				plainAuthority.runExternal(
					"repo.write",
					{ ...input, approvalId: "apr_phase_1" },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "grant_spent" });
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("failed delivery retries three times, interrupts the turn and revokes the bound grant", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "never.txt", content: "x" })],
					{ stopReason: "toolUse" },
				),
		]);
		const world = await openWorld({ faux, ownerDeliver: async () => "failed" });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const send = await world.service.sendMessage(session.id, {
				requestId: "req-s6-delivery01",
				content: "write",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const approval = world.approvals.listApprovals("pending").approvals[0];
			world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" });
			await waitFor(
				() => {
					const row = world.store.sqlite
						.query("SELECT delivery_state FROM approval_request WHERE id = ?;")
						.get(approval?.id ?? "") as { delivery_state: string };
					return row.delivery_state === "failed";
				},
				4000,
				25,
			);
			expect(world.deliverCalls.count).toBe(3);
			const row = world.store.sqlite
				.query("SELECT delivery_state, delivery_attempts, resolution_grant_id FROM approval_request WHERE id = ?;")
				.get(approval?.id ?? "") as {
				delivery_state: string;
				delivery_attempts: number;
				resolution_grant_id: string;
			};
			expect(row.delivery_attempts).toBe(3);
			const grant = world.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(row.resolution_grant_id) as { revoked_at: string | null };
			expect(grant.revoked_at).not.toBeNull();
			const turn = await waitTurnTerminal(world.store, send.receipt.turnId);
			expect(turn).toBe("interrupted");
			const turnRow = unitOfWork(world.store, (tx) => findTurnById(tx, send.receipt.turnId));
			expect(turnRow?.errorReason).toBe("approval_delivery_failed");
			const notice = world.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE turn_id = ? AND kind = 'notice';")
				.get(send.receipt.turnId) as { payload_json: string };
			expect(JSON.parse(notice.payload_json)).toMatchObject({ code: "approval_delivery_failed" });
			expect(existsSync(join(world.repo, "never.txt"))).toBe(false);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 8000);

	test("turn end expires pending approvals, revokes unused bound grants, and keeps session and always grants live", async () => {
		let releaseReady = false;
		let release: () => void = () => {
			void releaseReady;
		};
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			async () => {
				await new Promise<void>((resolve) => {
					release = resolve;
					releaseReady = true;
				});
				return fauxAssistantMessage("finished");
			},
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const send = await world.service.sendMessage(session.id, {
				requestId: "req-s6-expire-1",
				content: "run",
			});
			await waitFor(() => releaseReady, 5000, 20);
			const now = new Date().toISOString();
			const pendingId = "apr_pending_turn";
			const approvedId = "apr_approved_turn";
			const boundGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: session.id,
					capability: "edit",
					scope: "once",
					provenance: "approval",
					boundApprovalId: approvedId,
					boundTarget: workspaceTarget(world.projectId, "x"),
				}),
			);
			const sessionGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: session.id,
					capability: "edit",
					scope: "session",
					provenance: "approval",
				}),
			);
			const alwaysGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: null,
					capability: "edit",
					scope: "always",
					provenance: "approval",
				}),
			);
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId: pendingId, sessionId: session.id },
				(ctx, tx) => {
					insertApproval(ctx, tx, {
						id: pendingId,
						kind: "tool_permission",
						sourceType: "session",
						sourceId: session.id,
						sourceTurnId: send.receipt.turnId,
						title: "write",
						prompt: "write?",
						optionsJson: null,
						contextJson: JSON.stringify({
							turnId: send.receipt.turnId,
							callId: "c",
							tool: "write",
							capability: "edit",
							target: workspaceTarget(world.projectId, "x"),
							preview: "+x",
							isolation: "workspace",
						}),
						actionDigest: "d",
						inspectable: true,
						executorGeneration: world.driver.generation(),
						executorConversationRef: null,
						executorTaskRef: null,
						gateKey: pendingId,
						status: "pending",
						resolutionAction: null,
						resolutionNote: null,
						resolutionGrantId: null,
						deliveryState: "none",
						deliveryAttempts: 0,
						rev: 2,
						resolvedAt: null,
						createdAt: now,
					});
					insertApproval(ctx, tx, {
						id: approvedId,
						kind: "tool_permission",
						sourceType: "session",
						sourceId: session.id,
						sourceTurnId: send.receipt.turnId,
						title: "write",
						prompt: "write?",
						optionsJson: null,
						contextJson: JSON.stringify({
							turnId: send.receipt.turnId,
							callId: "c2",
							tool: "write",
							capability: "edit",
							target: workspaceTarget(world.projectId, "x"),
							preview: "+x",
							isolation: "workspace",
						}),
						actionDigest: "d2",
						inspectable: true,
						executorGeneration: world.driver.generation(),
						executorConversationRef: null,
						executorTaskRef: null,
						gateKey: approvedId,
						status: "approved",
						resolutionAction: "approve",
						resolutionNote: null,
						resolutionGrantId: boundGrant.id,
						deliveryState: "delivered",
						deliveryAttempts: 1,
						rev: 3,
						resolvedAt: now,
						createdAt: now,
					});
				},
				undefined,
			);
			release();
			expect(await waitTurnTerminal(world.store, send.receipt.turnId)).toBe("confirmed");
			const pending = unitOfWork(world.store, (tx) => findApprovalById(tx, pendingId));
			expect(pending).toMatchObject({ status: "expired", resolutionNote: "turn_ended" });
			const grantState = (id: string) =>
				world.store.sqlite
					.query("SELECT revoked_at, spent_at FROM auth_grant WHERE id = ?;")
					.get(id) as { revoked_at: string | null; spent_at: string | null };
			expect(grantState(boundGrant.id).revoked_at).not.toBeNull();
			expect(grantState(sessionGrant.id).revoked_at).toBeNull();
			expect(grantState(alwaysGrant.id).revoked_at).toBeNull();
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("recovery expires pending approvals and fails approved pending delivery with its grant revoked", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({ cwd: testRoot() });
			const now = new Date().toISOString();
			const boundGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: null,
					sessionId: session.id,
					capability: "read",
					scope: "once",
					provenance: "approval",
					boundApprovalId: "apr_rec_delivery",
					boundTarget: "workspace:none:x",
				}),
			);
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId: "apr_rec_pending" },
				(ctx, tx) => {
					insertApproval(ctx, tx, {
						id: "apr_rec_pending",
						kind: "tool_permission",
						sourceType: "session",
						sourceId: session.id,
						sourceTurnId: null,
						title: "read",
						prompt: "read?",
						optionsJson: null,
						contextJson: "{}",
						actionDigest: "d",
						inspectable: true,
						executorGeneration: "g",
						executorConversationRef: "c",
						executorTaskRef: "t",
						gateKey: "apr_rec_pending",
						status: "pending",
						resolutionAction: null,
						resolutionNote: null,
						resolutionGrantId: null,
						deliveryState: "none",
						deliveryAttempts: 0,
						rev: 1,
						resolvedAt: null,
						createdAt: now,
					});
				},
				undefined,
			);
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId: "apr_rec_delivery" },
				(ctx, tx) => {
					insertApproval(ctx, tx, {
						id: "apr_rec_delivery",
						kind: "tool_permission",
						sourceType: "session",
						sourceId: session.id,
						sourceTurnId: null,
						title: "read",
						prompt: "read?",
						optionsJson: null,
						contextJson: "{}",
						actionDigest: "d2",
						inspectable: true,
						executorGeneration: "g",
						executorConversationRef: "c",
						executorTaskRef: "t",
						gateKey: "apr_rec_delivery",
						status: "approved",
						resolutionAction: "approve",
						resolutionNote: null,
						resolutionGrantId: boundGrant.id,
						deliveryState: "pending",
						deliveryAttempts: 0,
						rev: 2,
						resolvedAt: now,
						createdAt: now,
					});
				},
				undefined,
			);
			recoverApprovalsBeforeBind(world.store, world.authority);
			const pending = unitOfWork(world.store, (tx) => findApprovalById(tx, "apr_rec_pending"));
			expect(pending).toMatchObject({ status: "expired", resolutionNote: "daemon_restart" });
			const delivery = unitOfWork(world.store, (tx) => findApprovalById(tx, "apr_rec_delivery"));
			expect(delivery?.deliveryState).toBe("failed");
			const grant = world.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(boundGrant.id) as { revoked_at: string | null };
			expect(grant.revoked_at).not.toBeNull();
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("read approval redacts and caps tool output while manual grants run without approval", async () => {
		const largeContent = `${"a".repeat(300000)} ${CANARY}`;
		writeFileSync(join(testRoot(), "placeholder"), "");
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		let secondRequest = "";
		faux.setResponses([
			() => fauxAssistantMessage("warmup"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("read", { path: "big.txt" })],
					{ stopReason: "toolUse" },
				),
			(context) => {
				secondRequest = JSON.stringify(context);
				return fauxAssistantMessage("read done");
			},
			() =>
				fauxAssistantMessage(
					[fauxToolCall("edit", { path: "edit.txt", oldText: "old", newText: "new" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("edit done"),
		]);
		const world = await openWorld({ faux });
		try {
			writeFileSync(join(world.repo, "big.txt"), largeContent);
			writeFileSync(join(world.repo, "edit.txt"), "old content");
			const grantService = createGrantAuthority({
				store: world.store,
				projectRepository: createProjectRepository(),
				authority: world.authority,
			});
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			grantService.create({
				requestId: "req-s6-manual-ed1",
				scope: "session",
				capability: "edit",
				projectId: world.projectId,
				sessionId: session.id,
			});
			// Opening the conversation mints the session_default read grant; revoke it so read needs an approval.
			const warmup = await world.service.sendMessage(session.id, {
				requestId: "req-s6-warm-0001",
				content: "warmup",
			});
			expect(await waitTurnTerminal(world.store, warmup.receipt.turnId)).toBe("confirmed");
			world.store.sqlite
				.query("UPDATE auth_grant SET revoked_at = ? WHERE session_id = ? AND provenance = 'session_default';")
				.run(new Date().toISOString(), session.id);
			const send = await world.service.sendMessage(session.id, {
				requestId: "req-s6-read-0001",
				content: "read big.txt",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const approval = world.approvals.listApprovals("pending").approvals[0];
			expect(approval?.inspectable).toBe(true);
			world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" });
			expect(await waitTurnTerminal(world.store, send.receipt.turnId)).toBe("confirmed");
			expect(secondRequest).not.toContain(CANARY);
			expect(secondRequest).toContain("truncated");
			const piDb = readFileSync(join(world.profileDir, "executor", "pi-durable.sqlite")).toString("utf8");
			expect(piDb).not.toContain(CANARY);

			// Restore the read grant and run an edit with the existing session edit grant; no approval is needed.
			world.store.sqlite
				.query("UPDATE auth_grant SET revoked_at = NULL WHERE session_id = ? AND provenance = 'session_default';")
				.run(session.id);
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s6-edit-0002",
				content: "edit edit.txt",
			});
			expect(await waitTurnTerminal(world.store, second.receipt.turnId)).toBe("confirmed");
			expect(world.approvals.listApprovals("pending").pendingCount).toBe(0);
			expect(readFileSync(join(world.repo, "edit.txt"), "utf8")).toBe("new content");
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 8000);

	test("resolve expires an approval whose session turn is no longer eligible", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({ cwd: testRoot() });
			const now = new Date().toISOString();
			world.authority.run(
				"session.record",
				{ origin: "system", sessionId: session.id },
				(ctx, tx) => {
					insertTurn(ctx, tx, {
						id: "trn_missing",
						sessionId: session.id,
						status: "interrupted",
						modelRef: "faux/faux-1",
						thinkingLevel: "high",
						providerCalls: 1,
						errorReason: "aborted",
						executorGeneration: world.driver.generation(),
						executorRef: null,
						usageJson: null,
						rev: 1,
						createdAt: now,
						startedAt: now,
						finishedAt: now,
					});
				},
				undefined,
			);
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId: "apr_elig", sessionId: session.id },
				(ctx, tx) => {
					insertApproval(ctx, tx, {
						id: "apr_elig",
						kind: "tool_permission",
						sourceType: "session",
						sourceId: session.id,
						sourceTurnId: "trn_missing",
						title: "read",
						prompt: "read?",
						optionsJson: null,
						contextJson: JSON.stringify({
							turnId: "trn_missing",
							callId: "c",
							tool: "read",
							capability: "read",
							target: "workspace:none:x",
							preview: "Read x",
							isolation: "workspace",
						}),
						actionDigest: "d",
						inspectable: true,
						executorGeneration: world.driver.generation(),
						executorConversationRef: "c",
						executorTaskRef: "t",
						gateKey: "apr_elig",
						status: "pending",
						resolutionAction: null,
						resolutionNote: null,
						resolutionGrantId: null,
						deliveryState: "none",
						deliveryAttempts: 0,
						rev: 1,
						resolvedAt: null,
						createdAt: now,
					});
				},
				undefined,
			);
			let error: unknown;
			try {
				world.approvals.resolveApproval("apr_elig", { digest: "d", action: "approve" });
			} catch (caught) {
				error = caught;
			}
			expect(error).toMatchObject({
				code: "approval_already_resolved",
				httpStatus: 409,
				details: { currentStatus: "expired" },
			});
			const expired = unitOfWork(world.store, (tx) => findApprovalById(tx, "apr_elig"));
			expect(expired).toMatchObject({ status: "expired", resolutionNote: "turn_ended" });
			const grants = world.store.sqlite.query("SELECT COUNT(*) AS count FROM auth_grant;").get() as { count: number };
			expect(grants.count).toBe(0);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("resolving an approval whose source has no owner still commits and logs approval_owner_missing", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const queue = createApprovalQueueService({
				store: world.store,
				authority: world.authority,
				redaction: world.redactor,
				logger: (line) => {
					world.logs.push(line);
				},
			});
			const now = new Date().toISOString();
			world.authority.run(
				"approval.create",
				{ origin: "system", approvalId: "apr_ownerless" },
				(ctx, tx) => {
					insertApproval(ctx, tx, {
						id: "apr_ownerless",
						kind: "factory_gate",
						sourceType: "factory_run",
						sourceId: "run_missing",
						sourceTurnId: null,
						title: "gate",
						prompt: "gate?",
						optionsJson: null,
						contextJson: "{}",
						actionDigest: "d",
						inspectable: true,
						executorGeneration: null,
						executorConversationRef: null,
						executorTaskRef: null,
						gateKey: null,
						status: "pending",
						resolutionAction: null,
						resolutionNote: null,
						resolutionGrantId: null,
						deliveryState: "none",
						deliveryAttempts: 0,
						rev: 1,
						resolvedAt: null,
						createdAt: now,
					});
				},
				undefined,
			);
			const resolved = queue.resolveApproval("apr_ownerless", { digest: "d", action: "deny", note: "nope" });
			expect(resolved.status).toBe("denied");
			expect(world.logs.some((line) => line.includes("approval_owner_missing"))).toBe(true);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

});

describe("S8 auto edit mode", () => {
	test("auto PATCH mints one session edit grant with provenance auto_mode and auto->ask revokes only auto grants", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const grantService = createGrantAuthority({
				store: world.store,
				projectRepository: createProjectRepository(),
				authority: world.authority,
			});
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const manual = grantService.create({
				requestId: "req-s8-manual-001",
				scope: "session",
				capability: "edit",
				projectId: world.projectId,
				sessionId: session.id,
			});
			const approvalGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: session.id,
					capability: "edit",
					scope: "session",
					provenance: "approval",
				}),
			);
			const auto = world.service.updateSession(session.id, { permissionMode: "auto" });
			expect(auto.permissionMode).toBe("auto");
			const autoGrants = world.store.sqlite
				.query("SELECT id, scope, capability, provenance, revoked_at FROM auth_grant WHERE session_id = ? AND provenance = 'auto_mode';")
				.all(session.id) as Array<{ id: string; scope: string; capability: string; provenance: string; revoked_at: string | null }>;
			expect(autoGrants.length).toBe(1);
			expect(autoGrants[0]).toMatchObject({
				scope: "session",
				capability: "edit",
				provenance: "auto_mode",
				revoked_at: null,
			});
			const auditsAfterFirst = (
				world.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit WHERE action = 'session.update';").get() as { count: number }
			).count;
			expect(auditsAfterFirst).toBe(1);

			// Repeating auto changes nothing.
			const repeated = world.service.updateSession(session.id, { permissionMode: "auto" });
			expect(repeated.permissionMode).toBe("auto");
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit WHERE action = 'session.update';").get() as { count: number }).count,
			).toBe(1);
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM auth_grant WHERE session_id = ? AND provenance = 'auto_mode';").get(session.id) as { count: number }).count,
			).toBe(1);

			const ask = world.service.updateSession(session.id, { permissionMode: "ask" });
			expect(ask.permissionMode).toBe("ask");
			const autoState = world.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(autoGrants[0]?.id ?? "") as { revoked_at: string | null };
			expect(autoState.revoked_at).not.toBeNull();
			for (const grantId of [manual.id, approvalGrant.id]) {
				const state = world.store.sqlite
					.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
					.get(grantId) as { revoked_at: string | null };
				expect(state.revoked_at).toBeNull();
			}
			const auditsAfterAsk = (
				world.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit WHERE action = 'session.update';").get() as { count: number }
			).count;
			world.service.updateSession(session.id, { permissionMode: "ask" });
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit WHERE action = 'session.update';").get() as { count: number }).count,
			).toBe(auditsAfterAsk);

			const chat = world.service.createSession({ cwd: testRoot() });
			try {
				world.service.updateSession(chat.id, { permissionMode: "auto" });
			} catch (error) {
				expect(error).toMatchObject({ code: "auto_mode_unavailable", httpStatus: 422 });
			}
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("auto runs write and edit without approvals, keeps bash asking, and leaves parked approvals pending", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "auto.txt", content: "auto" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("auto done"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "touch blocked.txt" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("bash done"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("edit", { path: "parked.txt", oldText: "old", newText: "new" })],
					{ stopReason: "toolUse" },
				),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("edit", { path: "second.txt", oldText: "old", newText: "new" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("edits done"),
		]);
		const world = await openWorld({ faux });
		try {
			writeFileSync(join(world.repo, "parked.txt"), "old");
			writeFileSync(join(world.repo, "second.txt"), "old");
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			world.service.updateSession(session.id, { permissionMode: "auto" });
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s8-auto-0001",
				content: "auto write",
			});
			expect(await waitTurnTerminal(world.store, first.receipt.turnId)).toBe("confirmed");
			expect(readFileSync(join(world.repo, "auto.txt"), "utf8")).toBe("auto");
			expect(world.approvals.listApprovals("all").approvals.length).toBe(0);

			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s8-auto-0002",
				content: "bash",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const bashApproval = world.approvals.listApprovals("pending").approvals[0];
			expect(bashApproval?.isolation).toBe("none");
			world.approvals.resolveApproval(bashApproval?.id ?? "", { digest: bashApproval?.digest ?? "", action: "deny" });
			expect(await waitTurnTerminal(world.store, second.receipt.turnId)).toBe("confirmed");
			expect(existsSync(join(world.repo, "blocked.txt"))).toBe(false);

			// Park an edit approval by switching back to ask first.
			world.service.updateSession(session.id, { permissionMode: "ask" });
			const third = await world.service.sendMessage(session.id, {
				requestId: "req-s8-auto-0003",
				content: "park edit",
			});
			await waitFor(() => world.approvals.listApprovals("pending").pendingCount === 1, 5000, 20);
			const parked = world.approvals.listApprovals("pending").approvals[0];
			// Enable auto while the edit is parked: the parked approval stays pending.
			world.service.updateSession(session.id, { permissionMode: "auto" });
			expect(world.approvals.listApprovals("pending").approvals[0]?.id).toBe(parked?.id);
			world.approvals.resolveApproval(parked?.id ?? "", { digest: parked?.digest ?? "", action: "deny" });
			expect(await waitTurnTerminal(world.store, third.receipt.turnId)).toBe("confirmed");
			// The next edit call ran without a new approval.
			expect(readFileSync(join(world.repo, "parked.txt"), "utf8")).toBe("old");
			expect(readFileSync(join(world.repo, "second.txt"), "utf8")).toBe("new");
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM approval_request;").get() as { count: number }).count,
			).toBe(2);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 10000);

	test("forks always start in ask and close revokes the auto grant", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			world.service.updateSession(session.id, { permissionMode: "auto" });
			const child = await world.service.forkSession(session.id, { atSeq: 0 });
			expect(child.permissionMode).toBe("ask");
			const autoGrants = world.store.sqlite
				.query("SELECT id FROM auth_grant WHERE session_id = ? AND provenance = 'auto_mode';")
				.all(session.id) as Array<{ id: string }>;
			expect(autoGrants.length).toBe(1);
			await world.service.closeSession(session.id);
			const closedGrant = world.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(autoGrants[0]?.id ?? "") as { revoked_at: string | null };
			expect(closedGrant.revoked_at).not.toBeNull();
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	});

	test("approving with once or session runs the parked call cleanly", async () => {
		for (const scope of ["once", "session"] as const) {
			const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
			faux.setResponses(
				scope === "once"
					? [
							() =>
								fauxAssistantMessage(
									[fauxToolCall("write", { path: "a.txt", content: "one" })],
									{ stopReason: "toolUse" },
								),
							() => fauxAssistantMessage("done"),
						]
					: [
							() =>
								fauxAssistantMessage(
									[fauxToolCall("write", { path: "a.txt", content: "one" })],
									{ stopReason: "toolUse" },
								),
							() =>
								fauxAssistantMessage(
									[fauxToolCall("write", { path: "b.txt", content: "two" })],
									{ stopReason: "toolUse" },
								),
							() => fauxAssistantMessage("done"),
						],
			);
			const world = await openWorld({ faux });
			try {
				const session = world.service.createSession({
					projectId: world.projectId,
					modelRef: "faux/faux-1",
				});
				const send = await world.service.sendMessage(session.id, {
					requestId: `req-s6-scope-${scope}`,
					content: "write a.txt",
				});
				await waitFor(
					() => world.approvals.listApprovals("pending").pendingCount === 1,
					5000,
					20,
				);
				const approval = world.approvals.listApprovals("pending").approvals[0];
				const resolved = world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "",
					action: "approve",
					grantScope: scope,
				});
				expect(resolved.status).toBe("approved");
				expect(await waitTurnTerminal(world.store, send.receipt.turnId, 8000)).toBe("confirmed");
				expect(readFileSync(join(world.repo, "a.txt"), "utf8")).toBe("one");
				if (scope !== "once") {
					expect(readFileSync(join(world.repo, "b.txt"), "utf8")).toBe("two");
					expect(world.approvals.listApprovals("pending").pendingCount).toBe(0);
				}
				const stored = unitOfWork(world.store, (tx) =>
					findApprovalById(tx, approval?.id ?? ""),
				);
				const boundGrant = world.store.sqlite
					.query("SELECT scope, spent_at FROM auth_grant WHERE bound_approval_id = ?;")
					.all(approval?.id ?? "") as Array<{ scope: string; spent_at: string | null }>;
				expect(boundGrant.length).toBe(1);
				expect(boundGrant[0]?.scope).toBe("once");
				expect(boundGrant[0]?.spent_at).not.toBeNull();
				expect(stored?.resolutionGrantId).not.toBeNull();
				if (scope === "session") {
					const unbound = world.store.sqlite
						.query("SELECT id FROM auth_grant WHERE scope = 'session' AND capability = 'edit' AND provenance = 'approval' AND session_id = ? AND bound_approval_id IS NULL AND revoked_at IS NULL;")
						.all(session.id) as Array<{ id: string }>;
					expect(unbound.length).toBe(1);
				}
			} finally {
				await world.approvals.close(Date.now() + 2000);
				await world.driver.close(1000);
				world.store.sqlite.close();
			}
		}
	}, 20000);

	test("reusing the same tool callId across turns creates a fresh approval", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "one.txt", content: "1" }, { id: "call_reused" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("done one"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "two.txt", content: "2" }, { id: "call_reused" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("done two"),
		]);
		const world = await openWorld({ faux });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s6-reuse-first",
				content: "write one.txt",
			});
			await waitFor(
				() => world.approvals.listApprovals("pending").pendingCount === 1,
				5000,
				20,
			);
			const firstApproval = world.approvals.listApprovals("pending").approvals[0];
			world.approvals.resolveApproval(firstApproval?.id ?? "", { digest: firstApproval?.digest ?? "", action: "approve" });
			expect(await waitTurnTerminal(world.store, first.receipt.turnId, 8000)).toBe("confirmed");
			expect(readFileSync(join(world.repo, "one.txt"), "utf8")).toBe("1");

			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s6-reuse-second",
				content: "write two.txt",
			});
			await waitFor(
				() => world.approvals.listApprovals("pending").pendingCount === 1,
				5000,
				20,
			);
			const secondApproval = world.approvals.listApprovals("pending").approvals[0];
			expect(secondApproval?.id).not.toBe(firstApproval?.id);
			world.approvals.resolveApproval(secondApproval?.id ?? "", { digest: secondApproval?.digest ?? "", action: "approve" });
			expect(await waitTurnTerminal(world.store, second.receipt.turnId, 8000)).toBe("confirmed");
			expect(readFileSync(join(world.repo, "two.txt"), "utf8")).toBe("2");
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 15000);

	test("a genuine delivery failure aborts the executor and lets the next turn run", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "never.txt", content: "x" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("next answer"),
		]);
		const world = await openWorld({ faux, ownerDeliver: async () => "failed" });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s6-genuine-first",
				content: "write never.txt",
			});
			await waitFor(
				() => world.approvals.listApprovals("pending").pendingCount === 1,
				5000,
				20,
			);
			const approval = world.approvals.listApprovals("pending").approvals[0];
			world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" });
			expect(await waitTurnTerminal(world.store, first.receipt.turnId, 6000)).toBe("interrupted");
			await waitFor(() => world.abortCalls.count === 1, 2000, 10);
			expect(world.abortCalls.count).toBe(1);

			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s6-genuine-second",
				content: "next turn",
			});
			expect(second.receipt.acceptedStatus).toBe("running");
			expect(await waitTurnTerminal(world.store, second.receipt.turnId, 6000)).toBe("confirmed");
			expect(existsSync(join(world.repo, "never.txt"))).toBe(false);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 12000);

	test("a stale delivery-failure repair never aborts the next turn", async () => {
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "parked.txt", content: "x" })],
					{ stopReason: "toolUse" },
				),
			async () => {
				await sleep(1600);
				return fauxAssistantMessage("second answer");
			},
		]);
		const world = await openWorld({ faux, ownerDeliver: async () => "failed" });
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const first = await world.service.sendMessage(session.id, {
				requestId: "req-s6-stale-first",
				content: "write parked.txt",
			});
			await waitFor(
				() => world.approvals.listApprovals("pending").pendingCount === 1,
				5000,
				20,
			);
			const approval = world.approvals.listApprovals("pending").approvals[0];
			world.approvals.resolveApproval(approval?.id ?? "", { digest: approval?.digest ?? "", action: "approve" });
			await sleep(50);
			await world.service.abortSession(session.id);
			world.abortCalls.count = 0;
			await sleep(150);
			const second = await world.service.sendMessage(session.id, {
				requestId: "req-s6-stale-second",
				content: "second turn",
			});
			expect(second.receipt.acceptedStatus).toBe("running");
			expect(first.receipt.turnId).not.toBe(second.receipt.turnId);
			await waitFor(
				() => {
					const current = unitOfWork(world.store, (tx) =>
						findApprovalById(tx, approval?.id ?? ""),
					);
					return current?.deliveryState === "failed";
				},
				4000,
				20,
			);
			expect(await waitTurnTerminal(world.store, second.receipt.turnId, 5000)).toBe("confirmed");
			expect(world.abortCalls.count).toBe(0);
		} finally {
			await world.approvals.close(Date.now() + 2000);
			await world.driver.close(1000);
			world.store.sqlite.close();
		}
	}, 10000);
});
