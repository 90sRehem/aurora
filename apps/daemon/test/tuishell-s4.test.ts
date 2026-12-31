import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { composedMigrations } from "../src/app/compose";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { findApprovalById, updateSession, findSessionById } from "../src/entities";
import { createApprovalQueueService, type ApprovalQueueService } from "../src/features/approval-queue";
import { createRegisterProject } from "../src/features/register-project";
import { createPiSessionService, type PiSessionService } from "../src/features/pi-session";
import type { WorktreePool } from "../src/shared/adapters";
import type { ProviderExecutor, StartTurnInput, TurnSink } from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	readonly sinks: TurnSink[] = [];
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
		return { executorRef: "conv_1" };
	}
	async startTurn(_input: StartTurnInput, sink: TurnSink) {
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

function makeRepo(): string {
	const path = join(testRoot(), `s4-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	const run = (args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: path,
			env: sanitizedGitEnv(process.env),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) throw new Error(result.stderr);
	};
	run(["init", "-q"]);
	run(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-q", "-m", "init"]);
	return realpathSync(path);
}

async function openWorld(): Promise<{
	store: ReturnType<typeof openStore>;
	service: PiSessionService;
	queue: ApprovalQueueService;
	authority: ReturnType<typeof createAuthority>;
	projectId: string;
	repo: string;
}> {
	const profileDir = join(testRoot(), `s4-profile-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s4" });
	const executor = new ScriptedExecutor();
	const authority = createAuthority({ store });
	const projectRepository = createProjectRepository();
	const projectService = createRegisterProject({ store, authority });
	const repo = makeRepo();
	const project = projectService.register({ name: `s4-${Date.now()}`, rootPath: repo });
	const worktreePool: WorktreePool = {
		async acquire() {
			throw new Error("not used");
		},
		async probe() {
			return "live";
		},
		async release() {
			return { kind: "preserved", reason: "not_used" };
		},
		async inspectRelease() {
			return { kind: "preserved", reason: "not_used" };
		},
		async inspectDiscard() {
			return { kind: "preserved", reason: "not_used" };
		},
		async discard() {
			return { kind: "preserved", reason: "not_used" };
		},
		async reconcile() {
			return [];
		},
	};
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: createRedactor(),
		worktreePool,
	});
	const queue = createApprovalQueueService({
		store,
		authority,
		redaction: createRedactor(),
		hub: service.hub,
		effectEligibility: {
			isEligible(query) {
				if (query.sessionId === null || query.turnId === null || query.generation === null) return false;
				return query.generation === executor.generation();
			},
		},
	});
	return { store, service, queue, authority, projectId: project.id, repo };
}

describe("S4 approval metadata, root and digest", () => {
	test("read/edit approvals allow once and session; shell approvals allow only once; root is included in the DTO and digest", async () => {
		const world = await openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			const turnIds: string[] = [];
			for (const tool of ["write", "bash"] as const) {
				if (turnIds.length === 0) {
					const sent = await world.service.sendMessage(session.id, {
						requestId: "req-s4-approval-1",
						content: "inspect",
					});
					expect(sent.status).toBe(202);
					turnIds.push(sent.receipt.turnId);
				}
				const result = await world.service.toolGate({
					conversationRef: "conv_1",
					taskRef: "task-1",
					callId: `call-${tool}`,
					toolName: tool,
					arguments: tool === "write" ? { path: "a.txt", content: "hi" } : { command: "echo hi" },
				});
				expect(result.kind).toBe("approval");
			}
			const pending = world.queue.listApprovals("pending").approvals;
			expect(pending).toHaveLength(2);
			const read = pending.find((item) => item.title.startsWith("write "));
			const bash = pending.find((item) => item.title === "bash command");
			expect(read?.allowedScopes).toEqual(["once", "session"]);
			expect(read?.root).toEqual({ kind: "project", path: world.repo });
			expect(read?.digest.length).toBeGreaterThan(20);
			expect(bash?.allowedScopes).toEqual(["once"]);
			expect(bash?.root).toEqual({ kind: "project", path: world.repo });

			// Wrong digest changes nothing and grants nothing.
			const grantsBefore = (
				world.store.sqlite.query("SELECT COUNT(*) AS count FROM auth_grant;").get() as { count: number }
			).count;
			let mismatch: unknown;
			try {
				world.queue.resolveApproval(read?.id ?? "", {
					action: "approve",
					digest: "wrong-digest",
				});
			} catch (error) {
				mismatch = error;
			}
			expect(mismatch).toMatchObject({ code: "approval_digest_mismatch", httpStatus: 409 });
			expect(
				(world.store.sqlite.query("SELECT COUNT(*) AS count FROM auth_grant;").get() as { count: number }).count,
			).toBe(grantsBefore);
			expect(
				unitOfWork(world.store, (tx) => findApprovalById(tx, read?.id ?? ""))?.status,
			).toBe("pending");

			// Shell cannot mint a session grant; read can.
			let shellSessionError: unknown;
			try {
				world.queue.resolveApproval(bash?.id ?? "", {
					action: "approve",
					digest: bash?.digest ?? "",
					grantScope: "session",
				});
			} catch (error) {
				shellSessionError = error;
			}
			expect(shellSessionError).toMatchObject({ code: "grant_scope_unavailable", httpStatus: 422 });
			let readAlwaysError: unknown;
			try {
				world.queue.resolveApproval(read?.id ?? "", {
					action: "approve",
					digest: read?.digest ?? "",
					grantScope: "always",
				});
			} catch (error) {
				readAlwaysError = error;
			}
			expect(readAlwaysError).toMatchObject({ code: "grant_scope_unavailable", httpStatus: 422 });
			const resolved = world.queue.resolveApproval(read?.id ?? "", {
				action: "approve",
				digest: read?.digest ?? "",
				grantScope: "session",
			});
			expect(resolved.status).toBe("approved");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a worktree root change after the gate fails the approved effect with project_root_changed", async () => {
		const world = await openWorld();
		try {
			const session = world.service.createSession({
				projectId: world.projectId,
				modelRef: "faux/faux-1",
			});
			// Turn this session into a leased fob session before creating the approval.
			const worktreeA = join(testRoot(), `s4-worktree-a-${Date.now()}`);
			mkdirSync(join(worktreeA, ".gitdir"), { recursive: true });
			const gitDirPath = join(worktreeA, ".gitdir");
			writeFileSync(join(worktreeA, ".git"), `gitdir: ${gitDirPath}\n`);
			const statsA = statSync(worktreeA, { bigint: true });
			const identityA =
				statsA.birthtimeNs === 0n
					? String(statsA.ino)
					: `${statsA.ino}:${statsA.birthtimeNs}`;
			world.authority.run(
				"session.record",
				{ origin: "system", sessionId: session.id },
				(ctx, tx) => {
					updateSession(ctx, tx, session.id, {
						worktreeProvider: "fob",
						worktreePath: worktreeA,
						worktreeLabel: "fob#1",
						worktreeLeaseId: "lease-1",
						worktreeLeaseHolder: "aurora:t:1",
						worktreeRootIdentity: identityA,
						worktreeGitDir: gitDirPath,
						worktreeCommonDir: gitDirPath,
						worktreeBaseSha: "abc",
						worktreeIgnoredManifest: JSON.stringify({ entries: [] }),
						worktreeState: "leased",
						worktreeReason: null,
					});
				},
			);
			const sent = await world.service.sendMessage(session.id, {
				requestId: "req-s4-root-1",
				content: "write a file",
			});
			expect(sent.status).toBe(202);
			const gate = await world.service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-root",
				callId: "call-root",
				toolName: "write",
				arguments: { path: "a.txt", content: "hello" },
			});
			expect(gate.kind).toBe("approval");
			const approval = world.queue
				.listApprovals("pending")
				.approvals.find((item) => item.title.startsWith("write "));
			expect(approval?.root).toEqual({ kind: "worktree", path: worktreeA });
			expect(approval?.digest).toBeTruthy();
			// Approve, then move the session to another root before the effect runs.
			world.queue.resolveApproval(approval?.id ?? "", {
				action: "approve",
				digest: approval?.digest ?? "",
			});
			world.authority.run(
				"session.record",
				{ origin: "system", sessionId: session.id },
				(ctx, tx) => {
					const row = findSessionById(tx, session.id);
					expect(row?.worktreePath).toBe(worktreeA);
					updateSession(ctx, tx, session.id, {
						worktreePath: join(testRoot(), "s4-worktree-b-missing"),
					});
				},
			);
			const executed = await world.service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-root",
				callId: "call-root",
				toolName: "write",
				arguments: { path: "a.txt", content: "hello" },
				approvalId: approval?.id,
				expectedRevision: "absent",
			});
			expect(executed.output).toBe("project_root_changed");
			expect(executed.isError).toBe(true);
			expect(existsSync(join(world.repo, "a.txt"))).toBe(false);
			expect(
				world.store.sqlite
					.query("SELECT COUNT(*) AS count FROM session_entry WHERE kind = 'tool_result';")
					.get() as { count: number },
			).toEqual({ count: 0 });
			await waitFor(() => world.store.sqlite !== undefined, 50, 10);
		} finally {
			world.store.sqlite.close();
		}
	});
});
