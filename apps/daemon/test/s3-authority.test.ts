import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import {
	createAuthority,
	EffectIndeterminate,
	lookupOperation,
	type Authority,
	type ChecksProbe,
	type MergeAuthority,
} from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { createGrantAuthority, type GrantAuthorityService } from "../src/features/grant-authority";
import { createRegisterProject, type RegisterProjectService } from "../src/features/register-project";
import {
	createForgeMergeAdapter,
	createShellAdapter,
	createWorkspaceFs,
	type ForgeMergePort,
} from "../src/shared/adapters";
import {
	assertEffectPermitOpen,
	createEffectPermit,
	shellTarget,
	type ExecutorIsolation,
	type EffectPermit,
} from "../src/shared/effect-context";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { daemonRoot, testRoot, waitFor } from "./support";

function runGit(args: readonly string[], cwd?: string): void {
	const result = spawnSync("git", [...args], {
		cwd,
		env: sanitizedGitEnv(process.env),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
}

let repoCounter = 0;
let worldCounter = 0;

function makeRepo(name: string): string {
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

type WorldOptions = {
	readonly profileDir?: string;
	readonly now?: () => Date;
	readonly checksProbe?: ChecksProbe;
	readonly mergeAuthority?: MergeAuthority;
	readonly executorIsolation?: ExecutorIsolation;
};

type World = {
	readonly store: Store;
	readonly authority: Authority;
	readonly projectService: RegisterProjectService;
	readonly grantService: GrantAuthorityService;
	readonly projectIds: { a: string; b: string };
	dispose(): void;
};

function createWorld(options: WorldOptions = {}): World {
	const profileDir = options.profileDir ?? join(testRoot(), `s3-profile-${(worldCounter += 1)}`);
	mkdirSync(profileDir, { recursive: true });
	const now = options.now ?? (() => new Date());
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({
		store,
		migrations: composedMigrations(),
		profileDir,
		instanceId: "s3-world",
		now: options.now ?? (() => new Date()),
	});
	const authority = createAuthority({
		store,
		now,
		checksProbe: options.checksProbe,
		mergeAuthority: options.mergeAuthority,
		executorIsolation: options.executorIsolation,
	});
	const projectRepository = createProjectRepository();
	const projectService = createRegisterProject({ store, authority, now });
	const grantService = createGrantAuthority({
		store,
		projectRepository,
		authority,
		now,
	});
	const repoA = makeRepo("repo-a");
	const repoB = makeRepo("repo-b");
	const projectA = projectService.register({ name: "proj-a", rootPath: repoA });
	const projectB = projectService.register({ name: "proj-b", rootPath: repoB });
	const nowIso = now().toISOString();
	for (const [sessionId, projectId] of [
		["ses_1", projectA.id],
		["ses_2", projectA.id],
		["ses_x", projectA.id],
		["ses_y", projectA.id],
		["ses_rollback", projectA.id],
		["ses_only", null],
	] as const) {
		store.sqlite
			.query(
				`INSERT OR IGNORE INTO session (id, project_id, cwd, title, model_ref, thinking_level, permission_mode, status, executor_ref, executor_state, forked_from_session_id, forked_at_seq, rev, last_active_at, created_at, closed_at)
				 VALUES (?, ?, ?, '', 'faux/faux-1', 'high', 'ask', 'open', NULL, 'ready', NULL, NULL, 0, ?, ?, NULL);`,
			)
			.run(sessionId, projectId, repoA, nowIso, nowIso);
	}
	return {
		store,
		authority,
		projectService,
		grantService,
		projectIds: { a: projectA.id, b: projectB.id },
		dispose() {
			store.sqlite.close();
		},
	};
}

function effectsFor(authority: Authority, action: string) {
	return authority.listEffects().filter((row) => row.action === action);
}

function grantRow(store: Store, id: string): Record<string, unknown> | null {
	return (
		(store.sqlite
			.query("SELECT * FROM auth_grant WHERE id = ?;")
			.get(id) as Record<string, unknown> | null) ?? null
	);
}

describe("grant matching and spending", () => {
	test("missing grant refuses with requiredScope and target, audited, call not invoked", async () => {
		const world = createWorld();
		try {
			let called = false;
			let error: unknown;
			try {
				await world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "file.txt",
						path: "file.txt",
					},
					async () => {
						called = true;
						return "x";
					},
				);
			} catch (caught) {
				error = caught;
			}
			expect(called).toBe(false);
			expect(error).toMatchObject({
				code: "missing_grant",
				httpStatus: 403,
				details: {
					requiredScope: "edit",
					target: `workspace:${world.projectIds.a}:file.txt`,
				},
			});
			const effects = effectsFor(world.authority, "repo.write");
			expect(effects.length).toBe(1);
			expect(effects[0]).toMatchObject({ outcome: "refused", reason: "missing_grant" });

			world.grantService.create({
				requestId: "req-edit-a-0001",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			let shellCalled = false;
			let shellError: unknown;
			const shellInput = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "shell",
				argv: ["true"],
			};
			try {
				await world.authority.runExternal("shell.exec", shellInput, async () => {
					shellCalled = true;
					return "x";
				});
			} catch (caught) {
				shellError = caught;
			}
			expect(shellCalled).toBe(false);
			expect(shellError).toMatchObject({
				code: "bound_grant_missing",
				details: {
					requiredScope: "shell",
					target: lookupOperation("shell.exec")?.deriveTarget(shellInput),
				},
			});

			let otherProjectCalled = false;
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.b,
						sessionId: "ses_1",
						target: "file.txt",
						path: "file.txt",
					},
					async () => {
						otherProjectCalled = true;
						return "x";
					},
				),
			).rejects.toMatchObject({ code: "missing_grant" });
			expect(otherProjectCalled).toBe(false);
		} finally {
			world.dispose();
		}
	});

	test("a once grant spends once, the row carries its grant_id, and a second effect is grant_spent", async () => {
		const world = createWorld();
		try {
			const grant = world.grantService.create({
				requestId: "req-once-0001",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			const seen: { permit: EffectPermit | null } = { permit: null };
			const result = await world.authority.runExternal(
				"repo.write",
				{
					origin: "session",
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					target: "file.txt",
					path: "file.txt",
				},
				async (permit) => {
					seen.permit = permit;
					return "ok";
				},
			);
			expect(result).toBe("ok");
			expect(seen.permit?.action).toBe("repo.write");
			expect(seen.permit?.capability).toBe("edit");
			expect(grantRow(world.store, grant.id)?.spent_at).toEqual(expect.any(String));
			const effects = effectsFor(world.authority, "repo.write");
			const completed = effects.find((row) => row.outcome === "completed");
			expect(completed?.grantId).toBe(grant.id);
			expect(completed?.operationId.startsWith("op_")).toBe(true);

			let secondCalled = false;
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "file.txt",
						path: "file.txt",
					},
					async () => {
						secondCalled = true;
						return "again";
					},
				),
			).rejects.toMatchObject({ code: "grant_spent", httpStatus: 403 });
			expect(secondCalled).toBe(false);
			const refused = effectsFor(world.authority, "repo.write").find(
				(row) => row.outcome === "refused",
			);
			expect(refused?.reason).toBe("grant_spent");
		} finally {
			world.dispose();
		}
	});

	test("matching is null-safe: session-bound grants, session-only grants and project equality hold", async () => {
		const world = createWorld();
		try {
			const sessionOnce = world.grantService.create({
				requestId: "req-sess-once-1",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
				sessionId: "ses_1",
			});
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_2",
						target: "file.txt",
						path: "file.txt",
					},
					async () => "no",
				),
			).rejects.toMatchObject({ code: "missing_grant" });

			await world.authority.runExternal(
				"repo.write",
				{
					origin: "session",
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					target: "file.txt",
					path: "file.txt",
				},
				async () => "yes",
			);
			expect(grantRow(world.store, sessionOnce.id)?.spent_at).toEqual(expect.any(String));

			unitOfWork(world.store, (tx) => {
				world.authority.mintSessionGrant(tx, {
					projectId: null,
					sessionId: "ses_only",
					capability: "edit",
					scope: "session",
				});
			});
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_only",
						target: "file.txt",
						path: "file.txt",
					},
					async () => "no",
				),
			).rejects.toMatchObject({ code: "missing_grant" });

			const always = world.grantService.create({
				requestId: "req-always-0001",
				scope: "always",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			for (const sessionId of ["ses_x", "ses_y"]) {
				await world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId,
						target: "file.txt",
						path: "file.txt",
					},
					async () => "ok",
				);
			}
			const alwaysRows = effectsFor(world.authority, "repo.write").filter(
				(row) => row.outcome === "completed" && row.grantId === always.id,
			);
			expect(alwaysRows.length).toBe(2);
		} finally {
			world.dispose();
		}
	});

	test("spent once is skipped when an always grant is live, and narrowest grant wins", async () => {
		const world = createWorld();
		try {
			const once = world.grantService.create({
				requestId: "req-priority-once",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			const always = world.grantService.create({
				requestId: "req-priority-always",
				scope: "always",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			const session = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					capability: "edit",
					scope: "session",
				}),
			);
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "file.txt",
				path: "file.txt",
			};
			await world.authority.runExternal("repo.write", input, okCall);
			await world.authority.runExternal("repo.write", input, okCall);
			await world.authority.runExternal("repo.write", input, okCall);
			const counts = (): Record<string, number> => {
				const result: Record<string, number> = {};
				for (const row of effectsFor(world.authority, "repo.write")) {
					if (row.outcome === "completed" && row.grantId !== null) {
						result[row.grantId] = (result[row.grantId] ?? 0) + 1;
					}
				}
				return result;
			};
			expect(counts()).toEqual({ [once.id]: 1, [session.id]: 2 });
			world.authority.endSession("ses_1");
			await world.authority.runExternal("repo.write", input, okCall);
			expect(counts()).toEqual({ [once.id]: 1, [session.id]: 2, [always.id]: 1 });
		} finally {
			world.dispose();
		}
	});

	test("two concurrent effects on one once grant let exactly one proceed", async () => {
		const world = createWorld();
		try {
			world.grantService.create({
				requestId: "req-concurrent-1",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "file.txt",
				path: "file.txt",
			};
			const settled = await Promise.allSettled([
				world.authority.runExternal("repo.write", input, deferredOkCall),
				world.authority.runExternal("repo.write", input, deferredOkCall),
			]);
			const fulfilled = settled.filter((entry) => entry.status === "fulfilled");
			const rejected = settled.filter((entry) => entry.status === "rejected");
			expect(fulfilled.length).toBe(1);
			expect(rejected.length).toBe(1);
			const rejectedError = (rejected[0] as PromiseRejectedResult).reason as { code?: string };
			expect(rejectedError.code).toBe("grant_spent");
			const effects = effectsFor(world.authority, "repo.write");
			expect(effects.map((row) => row.outcome).toSorted()).toEqual(["completed", "refused"]);
		} finally {
			world.dispose();
		}
	});

	test("auto_workspace approval policy still requires a matching grant", async () => {
		const world = createWorld();
		try {
			const repo = makeRepo("repo-auto");
			const project = world.projectService.register({
				name: "auto-project",
				rootPath: repo,
				approvalPolicy: "auto_workspace",
			});
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: project.id,
						sessionId: "ses_1",
						target: "file.txt",
						path: "file.txt",
					},
					async () => "ok",
				),
			).rejects.toMatchObject({ code: "missing_grant" });
		} finally {
			world.dispose();
		}
	});

	test("run refuses external operations and runExternal refuses database operations without spending a grant", async () => {
		const world = createWorld();
		try {
			const grant = world.grantService.create({
				requestId: "req-mode-grant-1",
				scope: "once",
				capability: "merge",
				projectId: world.projectIds.a,
			});
			let runCalled = false;
			expect(() =>
				world.authority.run(
					"pr.merge",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "forge:github.com/o/r#1",
						headSha: "abc",
					},
					() => {
						runCalled = true;
						return true;
					},
				),
			).toThrow();
			expect(runCalled).toBe(false);
			expect(grantRow(world.store, grant.id)?.spent_at).toBeNull();
			const refusedRun = effectsFor(world.authority, "pr.merge").find(
				(row) => row.outcome === "refused",
			);
			expect(refusedRun?.reason).toBe("operation_mode_mismatch");

			let externalCalled = false;
			await expect(
				world.authority.runExternal(
					"project.register",
					{ origin: "operator", projectId: "prj_1" },
					async () => {
						externalCalled = true;
						return true;
					},
				),
			).rejects.toMatchObject({ code: "operation_mode_mismatch", httpStatus: 400 });
			expect(externalCalled).toBe(false);
			const refusedExternal = effectsFor(world.authority, "project.register").find(
				(row) => row.outcome === "refused",
			);
			expect(refusedExternal?.reason).toBe("operation_mode_mismatch");
		} finally {
			world.dispose();
		}
	});

	test("a permit minted outside the authority boundary is refused at runtime", () => {
		const forged = createEffectPermit({
			operationId: "op_forged",
			action: "repo.write",
			capability: "edit",
			canonicalTarget: "workspace:prj_1:file.txt",
			origin: "session",
			projectId: "prj_1",
			sessionId: "ses_1",
		});
		try {
			let caught: unknown;
			try {
				assertEffectPermitOpen(forged.permit);
			} catch (error) {
				caught = error;
			}
			expect(caught).toMatchObject({ code: "permit_invalid", httpStatus: 403 });
		} finally {
			forged.close();
		}
	});
});

describe("external settlement and recovery", () => {
	test("definite failure, indeterminate and timeout settle the reserved row and keep the spend", async () => {
		const world = createWorld();
		try {
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "file.txt",
				path: "file.txt",
			};
			const failingGrant = world.grantService.create({
				requestId: "req-fail-0001",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			let captured: EffectPermit | null = null;
			await expect(
				world.authority.runExternal("repo.write", input, async (permit) => {
					captured = permit;
					throw new Error("boom");
				}),
			).rejects.toThrow("boom");
			expect(captured).not.toBeNull();
			if (captured !== null) {
				expect(() => assertEffectPermitOpen(captured as EffectPermit)).toThrow(/permit_closed|closed/);
				try {
					assertEffectPermitOpen(captured);
				} catch (error) {
					expect(error).toMatchObject({ code: "permit_closed" });
				}
			}
			expect(grantRow(world.store, failingGrant.id)?.spent_at).toEqual(expect.any(String));
			const failedRow = effectsFor(world.authority, "repo.write").find(
				(row) => row.outcome === "failed",
			);
			expect(failedRow?.reason).toBe("failed");
			expect(failedRow?.grantId).toBe(failingGrant.id);

			const indeterminateGrant = world.grantService.create({
				requestId: "req-indeterminate",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			await expect(
				world.authority.runExternal("repo.write", input, async () => {
					throw new EffectIndeterminate("lost receipt");
				}),
			).rejects.toBeInstanceOf(EffectIndeterminate);
			expect(grantRow(world.store, indeterminateGrant.id)?.spent_at).toEqual(expect.any(String));
			const unknownRows = effectsFor(world.authority, "repo.write").filter(
				(row) => row.outcome === "unknown",
			);
			expect(unknownRows.length).toBe(1);
			expect(unknownRows[0]?.reason).toBe("indeterminate");
			expect(world.authority.listUncertain().some((row) => row.reason === "indeterminate")).toBe(
				true,
			);

			const timeoutGrant = world.grantService.create({
				requestId: "req-timeout-01",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			await expect(
				world.authority.runExternal("repo.write", input, async () => {
					const error = new Error("request timed out");
					error.name = "TimeoutError";
					throw error;
				}),
			).rejects.toThrow();
			expect(grantRow(world.store, timeoutGrant.id)?.spent_at).toEqual(expect.any(String));
			const timeoutRow = effectsFor(world.authority, "repo.write").find(
				(row) => row.outcome === "unknown" && row.reason === "timeout",
			);
			expect(timeoutRow).toBeDefined();
		} finally {
			world.dispose();
		}
	});

	test("a killed external worker leaves a reserved row that startup recovery turns into unknown without replay", async () => {
		for (const mode of ["before-dispatch", "after-external"] as const) {
			const profileDir = join(testRoot(), `crash-${mode}`);
			const world = createWorld({ profileDir });
			const repo = makeRepo(`crash-repo-${mode}`);
			const project = world.projectService.register({
				name: `crash-${mode}`,
				rootPath: repo,
			});
			const grant = world.grantService.create({
				requestId: `req-crash-${mode}-1`,
				scope: "once",
				capability: "edit",
				projectId: project.id,
			});
			world.dispose();

			const marker = join(testRoot(), `marker-${mode}`);
			const externalFile = join(testRoot(), `external-${mode}.txt`);
			const worker = spawn(
				process.execPath,
				[
					join(daemonRoot, "test/fixtures/s3-external-worker.ts"),
					profileDir,
					project.id,
					mode,
					marker,
					externalFile,
				],
				{ stdio: "ignore" },
			);
			const exited = new Promise<void>((resolve) => worker.once("exit", () => resolve()));
			await waitFor(() => existsSync(marker), 10000, 20);
			worker.kill("SIGKILL");
			await exited;

			const env = {
				...process.env,
				AURORA_DATA_DIR: profileDir,
				AURORA_STATE_DIR: join(testRoot(), `crash-state-${mode}`),
			};
			const paths = resolveAuroraPaths(env);
			const daemon = startDaemon({
				paths,
				port: 0,
				installSignalHandlers: false,
				migrations: composedMigrations(),
				recoveryHooks: composedRecoveryHooks(),
				prepare: composedPrepare,
			});
			try {
				const row = daemon.store.sqlite
					.query("SELECT * FROM effect_audit WHERE action = 'repo.write';")
					.get() as Record<string, unknown>;
				expect(row.outcome).toBe("unknown");
				expect(row.reason).toBe("daemon_restart");
				expect(row.grant_id).toBe(grant.id);
				expect(row.settled_at).not.toBeNull();
				const grantDb = grantRow(daemon.store, grant.id);
				expect(grantDb?.spent_at).toEqual(expect.any(String));
			} finally {
				daemon.requestStop(true);
				await daemon.whenStopped;
			}

			if (mode === "after-external") {
				expect(readFileSync(externalFile, "utf8")).toBe("committed\n");
			} else {
				expect(existsSync(externalFile)).toBe(false);
			}

			const reopened = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
			try {
				const authority = createAuthority({ store: reopened });
				const uncertain = authority.listUncertain();
				expect(uncertain.some((row) => row.action === "repo.write")).toBe(true);
			} finally {
				reopened.sqlite.close();
			}
		}
	});
});

async function okCall(): Promise<string> {
	return "ok";
}

async function deferredOkCall(): Promise<string> {
	await Promise.resolve();
	return "ok";
}

function workspaceWorld() {
	const world = createWorld();
	return { world, resolveProject: projectResolverFor(world) };
}

function projectResolverFor(world: World) {
	const repository = createProjectRepository();
	return (projectId: string | null) => {
		if (projectId === null) {
			return null;
		}
		const row = unitOfWork(world.store, (tx) => repository.findById(tx, projectId));
		return row === null
			? null
			: { rootPath: row.rootPath, rootIdentity: row.rootIdentity };
	};
}

describe("workspace filesystem adapter", () => {
	test("writes under a permit, rejects action/target mismatches, and closes permits after settle", async () => {
		const { world, resolveProject } = workspaceWorld();
		try {
			const repoA = (world.store.sqlite
				.query("SELECT root_path FROM project WHERE id = ?;")
				.get(world.projectIds.a) as { root_path: string }).root_path;
			const workspaceFs = createWorkspaceFs({ resolveProject });
			const editGrant = world.grantService.create({
				requestId: "req-ws-edit-0001",
				scope: "always",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			expect(editGrant.id.startsWith("grt_")).toBe(true);
			world.grantService.create({
				requestId: "req-ws-read-0001",
				scope: "always",
				capability: "read",
				projectId: world.projectIds.a,
			});

			const writeResult = await world.authority.runExternal(
				"repo.write",
				{
					origin: "session",
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					target: "file-a.txt",
					path: "file-a.txt",
				},
				async (permit) => workspaceFs.write(permit, "file-a.txt", "hello"),
			);
			expect(writeResult).toEqual({ path: "file-a.txt", bytes: 5 });
			expect(readFileSync(join(repoA, "file-a.txt"), "utf8")).toBe("hello");

			await expect(
				world.authority.runExternal(
					"repo.read",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "file-a.txt",
						path: "file-a.txt",
					},
					async (permit) => workspaceFs.read(permit, "file-a.txt"),
				),
			).resolves.toEqual({
				content: "hello",
				revision: expect.stringMatching(/^[0-9a-f]{64}$/),
			});

			await expect(
				world.authority.runExternal(
					"repo.read",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "read-me.txt",
						path: "read-me.txt",
					},
					async (permit) => workspaceFs.write(permit, "read-me.txt", "x"),
				),
			).rejects.toMatchObject({ code: "permit_mismatch" });
			expect(existsSync(join(repoA, "read-me.txt"))).toBe(false);

			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "file-a.txt",
						path: "file-a.txt",
					},
					async (permit) => workspaceFs.write(permit, "other.txt", "x"),
				),
			).rejects.toMatchObject({ code: "permit_mismatch" });
			expect(existsSync(join(repoA, "other.txt"))).toBe(false);

			let settledPermit: EffectPermit | null = null;
			await world.authority.runExternal(
				"repo.write",
				{
					origin: "session",
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					target: "late.txt",
					path: "late.txt",
				},
				async (permit) => {
					settledPermit = permit;
					return "done";
				},
			);
			expect(settledPermit).not.toBeNull();
			if (settledPermit !== null) {
				await expect(
					Promise.resolve().then(() =>
						workspaceFs.write(settledPermit as EffectPermit, "late.txt", "x"),
					),
				).rejects.toMatchObject({ code: "permit_closed" });
			}
			expect(existsSync(join(repoA, "late.txt"))).toBe(false);
		} finally {
			world.dispose();
		}
	});

	test("rejects escaping, symlinked and replaced roots, and unsupported kernels", async () => {
		const { world, resolveProject } = workspaceWorld();
		try {
			const repoA = (world.store.sqlite
				.query("SELECT root_path FROM project WHERE id = ?;")
				.get(world.projectIds.a) as { root_path: string }).root_path;
			world.grantService.create({
				requestId: "req-ws-edit-0002",
				scope: "always",
				capability: "edit",
				projectId: world.projectIds.a,
			});
			const workspaceFs = createWorkspaceFs({ resolveProject });

			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "../escape.txt",
						path: "../escape.txt",
					},
					async (permit) => workspaceFs.write(permit, "../escape.txt", "x"),
				),
			).rejects.toMatchObject({ code: "path_outside_workspace" });
			expect(existsSync(join(testRoot(), "escape.txt"))).toBe(false);

			const absolute = join(testRoot(), "absolute-escape.txt");
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: absolute,
						path: absolute,
					},
					async (permit) => workspaceFs.write(permit, absolute, "x"),
				),
			).rejects.toMatchObject({ code: "path_outside_workspace" });
			expect(existsSync(absolute)).toBe(false);

			const outside = join(testRoot(), "outside-dir");
			mkdirSync(outside, { recursive: true });
			mkdirSync(join(repoA, "sub"), { recursive: true });
			symlinkSync(outside, join(repoA, "sub", "escape"));
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "sub/escape/out.txt",
						path: "sub/escape/out.txt",
					},
					async (permit) => workspaceFs.write(permit, "sub/escape/out.txt", "x"),
				),
			).rejects.toMatchObject({ code: "path_outside_workspace" });
			expect(existsSync(join(outside, "out.txt"))).toBe(false);

			const unsupported = createWorkspaceFs({ resolveProject, disableOpenAt2: true });
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "unsupported.txt",
						path: "unsupported.txt",
					},
					async (permit) => unsupported.write(permit, "unsupported.txt", "x"),
				),
			).rejects.toMatchObject({ code: "workspace_fs_unsupported" });
			expect(existsSync(join(repoA, "unsupported.txt"))).toBe(false);

			renameSync(repoA, `${repoA}-old`);
			mkdirSync(repoA, { recursive: true });
			await expect(
				world.authority.runExternal(
					"repo.write",
					{
						origin: "session",
						projectId: world.projectIds.a,
						sessionId: "ses_1",
						target: "changed.txt",
						path: "changed.txt",
					},
					async (permit) => workspaceFs.write(permit, "changed.txt", "x"),
				),
			).rejects.toMatchObject({ code: "project_root_changed" });
			expect(existsSync(join(repoA, "changed.txt"))).toBe(false);
		} finally {
			world.dispose();
		}
	});
});

function mintShellApprovalGrant(
	world: World,
	argv: readonly string[],
	approvalId: string,
): void {
	unitOfWork(world.store, (tx) => {
		world.authority.mintSessionGrant(tx, {
			projectId: world.projectIds.a,
			sessionId: "ses_1",
			capability: "shell",
			scope: "once",
			provenance: "approval",
			boundApprovalId: approvalId,
			boundTarget: shellTarget(world.projectIds.a, argv),
		});
	});
}

describe("shell isolation seam", () => {
	test("default isolation is none with verify false and the shell adapter spawns through it", async () => {
		const { world, resolveProject } = workspaceWorld();
		try {
			const argv = ["true"];
			const approvalId = "apr_shell_default1";
			mintShellApprovalGrant(world, argv, approvalId);
			const shell = createShellAdapter({ resolveProject });
			const result = await world.authority.runExternal(
				"shell.exec",
				{
					origin: "session",
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					target: "shell",
					argv,
					approvalId,
				},
				async (permit) => {
					const verified = await permit.isolation.verify();
					const run = shell.run(permit, ["true"]);
					return { kind: permit.isolation.kind, verified, exitCode: run.exitCode };
				},
			);
			expect(result).toEqual({ kind: "none", verified: false, exitCode: 0 });
		} finally {
			world.dispose();
		}
	});

	test("the shell adapter binds argv and the project root cwd to the permit", async () => {
		const { world, resolveProject } = workspaceWorld();
		try {
			const repoA = (
				world.store.sqlite
					.query("SELECT root_path FROM project WHERE id = ?;")
					.get(world.projectIds.a) as { root_path: string }
			).root_path;
			const shell = createShellAdapter({ resolveProject });
			const argv = ["pwd"];
			const approvalId = "apr_shell_bound_1";
			mintShellApprovalGrant(world, argv, approvalId);
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "ignored",
				argv,
				approvalId,
			};
			const ran = await world.authority.runExternal("shell.exec", input, async (permit) =>
				shell.run(permit, argv),
			);
			expect(ran.exitCode).toBe(0);
			expect(ran.stdout.trim()).toBe(repoA);

			const marker = join(testRoot(), "shell-argv-mismatch-marker");
			const approvalId2 = "apr_shell_bound_2";
			mintShellApprovalGrant(world, argv, approvalId2);
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{ ...input, approvalId: approvalId2 },
					async (permit) => shell.run(permit, ["touch", marker]),
				),
			).rejects.toMatchObject({ code: "permit_mismatch" });
			expect(existsSync(marker)).toBe(false);
		} finally {
			world.dispose();
		}
	});

	test("an injected isolation provider is attached to every shell permit and wrap is invoked once per run", async () => {
		let wrapCalls = 0;
		const fakeIsolation: ExecutorIsolation = {
			kind: "bwrap",
			async verify() {
				return true;
			},
			wrap(_argv) {
				wrapCalls += 1;
				return ["true"];
			},
		};
		const world = createWorld({ executorIsolation: fakeIsolation });
		try {
			const shell = createShellAdapter({ resolveProject: projectResolverFor(world) });
			const argv = ["echo", "hi"];
			const approvalId1 = "apr_shell_fake_1";
			const approvalId2 = "apr_shell_fake_2";
			mintShellApprovalGrant(world, argv, approvalId1);
			mintShellApprovalGrant(world, argv, approvalId2);
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "shell",
				argv,
				approvalId: approvalId1,
			};
			const kind = await world.authority.runExternal("shell.exec", input, async (permit) => {
				shell.run(permit, argv);
				return permit.isolation.kind;
			});
			expect(kind).toBe("bwrap");
			expect(wrapCalls).toBe(1);
			await world.authority.runExternal(
				"shell.exec",
				{ ...input, approvalId: approvalId2 },
				async (permit) => {
					shell.run(permit, argv);
					return permit.isolation.kind;
				},
			);
			expect(wrapCalls).toBe(2);
		} finally {
			world.dispose();
		}
	});
});

const target = "forge:github.com/owner/repo#1";
const headSha = "sha-1";

type MergeHarness = {
	readonly world: World;
	readonly now: { current: number };
	setProbe(status: "green" | "pending" | "failing" | "missing", onCheck?: () => void): void;
	setApproval(approval: {
		approvalId: string;
		target: string;
		approvedHeadSha: string;
		expiresAt: string;
	} | null): void;
};

function mergeWorld(): MergeHarness {
	const now = { current: Date.parse("2026-12-29T12:00:00.000Z") };
	let probeStatus: "green" | "pending" | "failing" | "missing" = "missing";
	let onCheck: (() => void) | undefined;
	let approval: {
		approvalId: string;
		target: string;
		approvedHeadSha: string;
		expiresAt: string;
	} | null = null;
	const checksProbe: ChecksProbe = {
		async status() {
			onCheck?.();
			return probeStatus;
		},
	};
	const mergeAuthority: MergeAuthority = {
		resolve() {
			return approval;
		},
	};
	const world = createWorld({
		now: () => new Date(now.current),
		checksProbe,
		mergeAuthority,
	});
	return {
		world,
		now,
		setProbe(status, callback) {
			probeStatus = status;
			onCheck = callback;
		},
		setApproval(next) {
			approval = next;
		},
	};
}

function mergeInput(overrides: Record<string, unknown> = {}) {
	return {
		origin: "session" as const,
		projectId: "",
		sessionId: "ses_1",
		target,
		headSha,
		...overrides,
	};
}

describe("merge seam", () => {
	test("defaults refuse: checks missing is 409 checks_not_green and green with no approval is 403 merge_unauthorized", async () => {
		const defaultWorld = createWorld();
		try {
			const grant = defaultWorld.grantService.create({
				requestId: "req-merge-default1",
				scope: "once",
				capability: "merge",
				projectId: defaultWorld.projectIds.a,
			});
			let called = false;
			await expect(
				defaultWorld.authority.runExternal(
					"pr.merge",
					{
						origin: "session",
						projectId: defaultWorld.projectIds.a,
						sessionId: "ses_1",
						target,
						headSha,
					},
					async () => {
						called = true;
						return "merged";
					},
				),
			).rejects.toMatchObject({ code: "checks_not_green", httpStatus: 409 });
			expect(called).toBe(false);
			expect(grantRow(defaultWorld.store, grant.id)?.spent_at).toBeNull();
			const refusals = effectsFor(defaultWorld.authority, "pr.merge");
			expect(refusals.some((row) => row.reason === "checks_not_green")).toBe(true);
		} finally {
			defaultWorld.dispose();
		}

		const harness = mergeWorld();
		try {
			harness.setProbe("green");
			harness.setApproval(null);
			const grant = harness.world.grantService.create({
				requestId: "req-merge-unauth1",
				scope: "once",
				capability: "merge",
				projectId: harness.world.projectIds.a,
			});
			await expect(
				harness.world.authority.runExternal(
					"pr.merge",
					mergeInput({ projectId: harness.world.projectIds.a }),
					async () => "merged",
				),
			).rejects.toMatchObject({ code: "merge_unauthorized", httpStatus: 403 });
			expect(grantRow(harness.world.store, grant.id)?.spent_at).toBeNull();
			expect(
				effectsFor(harness.world.authority, "pr.merge").some(
					(row) => row.reason === "merge_unauthorized",
				),
			).toBe(true);
		} finally {
			harness.world.dispose();
		}
	});

	test("pending, failing and missing checks all refuse with checks_not_green", async () => {
		const harness = mergeWorld();
		try {
			harness.world.grantService.create({
				requestId: "req-merge-checks-1",
				scope: "once",
				capability: "merge",
				projectId: harness.world.projectIds.a,
			});
			for (const status of ["pending", "failing", "missing"] as const) {
				harness.setProbe(status);
				await expect(
					harness.world.authority.runExternal(
						"pr.merge",
						mergeInput({ projectId: harness.world.projectIds.a }),
						async () => "merged",
					),
				).rejects.toMatchObject({ code: "checks_not_green", httpStatus: 409 });
			}
		} finally {
			harness.world.dispose();
		}
	});

	test("expired approval, wrong target and head mismatch refuse before spend", async () => {
		const harness = mergeWorld();
		try {
			const grant = harness.world.grantService.create({
				requestId: "req-merge-refuse-1",
				scope: "once",
				capability: "merge",
				projectId: harness.world.projectIds.a,
			});
			harness.setProbe("green", () => {
				harness.now.current += 2000;
			});
			harness.setApproval({
				approvalId: "appr_exp",
				target,
				approvedHeadSha: headSha,
				expiresAt: new Date(harness.now.current + 1000).toISOString(),
			});
			await expect(
				harness.world.authority.runExternal(
					"pr.merge",
					mergeInput({ projectId: harness.world.projectIds.a }),
					async () => "merged",
				),
			).rejects.toMatchObject({ code: "merge_authorization_expired", httpStatus: 403 });
			expect(grantRow(harness.world.store, grant.id)?.spent_at).toBeNull();

			harness.setProbe("green");
			harness.setApproval({
				approvalId: "appr_target",
				target: "forge:github.com/owner/repo#2",
				approvedHeadSha: headSha,
				expiresAt: new Date(harness.now.current + 60000).toISOString(),
			});
			await expect(
				harness.world.authority.runExternal(
					"pr.merge",
					mergeInput({ projectId: harness.world.projectIds.a }),
					async () => "merged",
				),
			).rejects.toMatchObject({ code: "merge_target_mismatch", httpStatus: 403 });
			expect(grantRow(harness.world.store, grant.id)?.spent_at).toBeNull();

			harness.setApproval({
				approvalId: "appr_head",
				target,
				approvedHeadSha: "sha-2",
				expiresAt: new Date(harness.now.current + 60000).toISOString(),
			});
			await expect(
				harness.world.authority.runExternal(
					"pr.merge",
					mergeInput({ projectId: harness.world.projectIds.a }),
					async () => "merged",
				),
			).rejects.toMatchObject({ code: "head_mismatch", httpStatus: 409 });
			expect(grantRow(harness.world.store, grant.id)?.spent_at).toBeNull();
		} finally {
			harness.world.dispose();
		}
	});

	test("a green approval merges through a conditional forge call and a later head conflict settles failed", async () => {
		const harness = mergeWorld();
		try {
			const grant = harness.world.grantService.create({
				requestId: "req-merge-ok-0001",
				scope: "once",
				capability: "merge",
				projectId: harness.world.projectIds.a,
			});
			harness.setProbe("green");
			harness.setApproval({
				approvalId: "appr_ok",
				target,
				approvedHeadSha: headSha,
				expiresAt: new Date(harness.now.current + 60000).toISOString(),
			});
			const mergeRequests: Array<{ target: string; expectedHeadSha: string }> = [];
			const port: ForgeMergePort = {
				async mergePullRequest(request) {
					mergeRequests.push(request);
					return { status: "merged" };
				},
			};
			const forge = createForgeMergeAdapter(port);
			const merged = await harness.world.authority.runExternal(
				"pr.merge",
				mergeInput({ projectId: harness.world.projectIds.a }),
				async (permit) => {
					expect(permit.expectedHeadSha).toBe(headSha);
					return await forge.merge(permit);
				},
			);
			expect(merged).toEqual({ merged: true });
			expect(mergeRequests).toEqual([{ target, expectedHeadSha: headSha }]);
			expect(grantRow(harness.world.store, grant.id)?.spent_at).toEqual(expect.any(String));
			const completed = effectsFor(harness.world.authority, "pr.merge").find(
				(row) => row.outcome === "completed",
			);
			expect(completed?.grantId).toBe(grant.id);

			const secondGrant = harness.world.grantService.create({
				requestId: "req-merge-conflict1",
				scope: "once",
				capability: "merge",
				projectId: harness.world.projectIds.a,
			});
			const conflictPort: ForgeMergePort = {
				async mergePullRequest() {
					return { status: "head_conflict" };
				},
			};
			const conflictForge = createForgeMergeAdapter(conflictPort);
			await expect(
				harness.world.authority.runExternal(
					"pr.merge",
					mergeInput({ projectId: harness.world.projectIds.a }),
					async (permit) => conflictForge.merge(permit),
				),
			).rejects.toMatchObject({ code: "head_mismatch" });
			expect(grantRow(harness.world.store, secondGrant.id)?.spent_at).toEqual(expect.any(String));
			const failed = effectsFor(harness.world.authority, "pr.merge").find(
				(row) => row.outcome === "failed" && row.grantId === secondGrant.id,
			);
			expect(failed?.reason).toBe("head_mismatch");
		} finally {
			harness.world.dispose();
		}
	});
});

describe("session grant lifecycle", () => {
	test("mintSessionGrant shares the caller transaction and rolls back with it", () => {
		const world = createWorld();
		try {
			const committed = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					capability: "edit",
					scope: "session",
				}),
			);
			expect(grantRow(world.store, committed.id)).not.toBeNull();
			expect(() =>
				unitOfWork(world.store, (tx) => {
					world.authority.mintSessionGrant(tx, {
						projectId: world.projectIds.a,
						sessionId: "ses_rollback",
						capability: "edit",
						scope: "session",
					});
					throw new Error("rollback");
				}),
			).toThrow("rollback");
			const rows = world.store.sqlite
				.query("SELECT session_id FROM auth_grant;")
				.all() as Array<{ session_id: string }>;
			expect(rows.map((row) => row.session_id)).toEqual(["ses_1"]);
		} finally {
			world.dispose();
		}
	});

	test("endSession revokes only that session's live grants and an admitted effect still settles", async () => {
		const world = createWorld();
		try {
			const input = {
				origin: "session" as const,
				projectId: world.projectIds.a,
				sessionId: "ses_1",
				target: "file.txt",
				path: "file.txt",
			};
			unitOfWork(world.store, (tx) => {
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					capability: "edit",
					scope: "session",
				});
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectIds.a,
					sessionId: "ses_1",
					capability: "read",
					scope: "session",
				});
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectIds.a,
					sessionId: "ses_2",
					capability: "edit",
					scope: "session",
				});
			});
			const onceWithSession = world.grantService.create({
				requestId: "req-session-once2",
				scope: "once",
				capability: "edit",
				projectId: world.projectIds.a,
				sessionId: "ses_1",
			});
			const revoked = world.authority.endSession("ses_1");
			expect(revoked).toBe(3);
			const rows = world.store.sqlite
				.query("SELECT id, session_id, revoked_at FROM auth_grant;")
				.all() as Array<{ id: string; session_id: string; revoked_at: string | null }>;
			for (const row of rows) {
				if (row.session_id === "ses_1") {
					expect(row.revoked_at).not.toBeNull();
				} else {
					expect(row.revoked_at).toBeNull();
				}
			}
			expect(grantRow(world.store, onceWithSession.id)?.revoked_at).not.toBeNull();
			await expect(
				world.authority.runExternal("repo.write", input, async () => "no"),
			).rejects.toMatchObject({ code: "missing_grant" });

			const inFlight = await world.authority.runExternal(
				"repo.write",
				{ ...input, sessionId: "ses_2" },
				async () => {
					world.authority.endSession("ses_2");
					return "continued";
				},
			);
			expect(inFlight).toBe("continued");
			const completed = effectsFor(world.authority, "repo.write").find(
				(row) => row.outcome === "completed" && row.origin === "session",
			);
			expect(completed?.reason).toBeNull();
			await expect(
				world.authority.runExternal(
					"repo.write",
					{ ...input, sessionId: "ses_2" },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "missing_grant" });
		} finally {
			world.dispose();
		}
	});
});
