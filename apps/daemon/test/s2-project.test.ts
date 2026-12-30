import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository, type NewProject } from "../src/entities/project";
import { createRegisterProject } from "../src/features/register-project";
import { isValidBranchName, sanitizedGitEnv, validateGitRoot } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork } from "../src/shared/store";
import { AppError } from "../src/shared/errors";
import { testRoot } from "./support";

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

function makeRepo(name: string): string {
	const path = join(testRoot(), name);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q"], path);
	runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-q", "-m", "init"],
		path,
	);
	return realpathSync(path);
}

function expectedRootIdentity(path: string): string {
	const stats = statSync(path, { bigint: true });
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

async function withComposedDaemon(run: (daemon: DaemonHandle) => Promise<void>): Promise<void> {
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), "s2-data"),
	});
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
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

function authedPost(daemon: DaemonHandle, path: string, body: unknown): Promise<Response> {
	return fetch(`http://127.0.0.1:${daemon.port}${path}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${daemon.token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

function auditRows(daemon: DaemonHandle): Array<Record<string, unknown>> {
	return daemon.store.sqlite
		.query("SELECT * FROM effect_audit ORDER BY created_at, operation_id;")
		.all() as Array<Record<string, unknown>>;
}

function projectRows(daemon: DaemonHandle): Array<Record<string, unknown>> {
	return daemon.store.sqlite
		.query("SELECT * FROM project ORDER BY created_at, id;")
		.all() as Array<Record<string, unknown>>;
}

function setupDirectService(
	now: () => Date,
	logger?: (line: string) => void,
): {
	store: ReturnType<typeof openStore>;
	authority: ReturnType<typeof createAuthority>;
	service: ReturnType<typeof createRegisterProject>;
} {
	const profileDir = join(testRoot(), "direct-profile");
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({
		store,
		migrations: composedMigrations(),
		profileDir,
		instanceId: "direct",
		now,
	});
	const authority = createAuthority({ store, now, logger });
	const service = createRegisterProject({ store, authority, now, logger });
	return { store, authority, service };
}

describe("POST /api/projects", () => {
	test("registers a git repo with one operator audit row in one transaction", async () => {
		const repo = makeRepo("repo-alpha");
		await withComposedDaemon(async (daemon) => {
			const response = await authedPost(daemon, "/api/projects", {
				name: "alpha",
				rootPath: repo,
			});
			expect(response.status).toBe(201);
			const body = (await response.json()) as {
				project: {
					id: string;
					name: string;
					rootPath: string;
					defaultBranch: string;
					approvalPolicy: string;
					status: string;
					createdAt: string;
				};
			};
			expect(body.project.id.startsWith("prj_")).toBe(true);
			expect(body.project.name).toBe("alpha");
			expect(body.project.rootPath).toBe(realpathSync(repo));
			expect(body.project.defaultBranch).toBe("main");
			expect(body.project.approvalPolicy).toBe("ask");
			expect(body.project.status).toBe("active");
			expect(body.project.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

			const rows = projectRows(daemon);
			expect(rows.length).toBe(1);
			expect(rows[0]?.root_identity).toBe(expectedRootIdentity(realpathSync(repo)));

			const audits = auditRows(daemon);
			expect(audits.length).toBe(1);
			expect(audits[0]).toMatchObject({
				origin: "operator",
				action: "project.register",
				outcome: "completed",
				grant_id: null,
				reason: null,
			});
			expect(String(audits[0]?.operation_id)).toMatch(/^op_/);
			expect(String(audits[0]?.target)).toBe(`project:${body.project.id}`);
			expect(audits[0]?.settled_at).not.toBeNull();

			const list = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			expect(list.status).toBe(200);
			expect(await list.json()).toEqual({ projects: [body.project] });
		});
	});

	test("GET /api/projects returns an empty list when no projects exist", async () => {
		await withComposedDaemon(async (daemon) => {
			const response = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ projects: [] });
		});
	});

	test("list is ordered by createdAt then id", () => {
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const { store, service } = setupDirectService(() => fixed);
		try {
			const repoA = makeRepo("order-a");
			const repoB = makeRepo("order-b");
			const first = service.register({ name: "one", rootPath: repoA });
			const second = service.register({ name: "two", rootPath: repoB });
			const listed = service.list();
			expect(listed.length).toBe(2);
			const expected = [first, second].toSorted((left, right) => {
				if (left.createdAt !== right.createdAt) {
					return left.createdAt < right.createdAt ? -1 : 1;
				}
				return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
			});
			expect(listed).toEqual(expected);
		} finally {
			store.sqlite.close();
		}
	});
});

describe("project validation", () => {
	test("validateGitRoot rejects non-git, non-root, bare, relative and file paths", () => {
		const root = testRoot();
		const repo = makeRepo("validate-repo");
		const plain = join(root, "plain");
		mkdirSync(plain, { recursive: true });
		const sub = join(repo, "sub");
		mkdirSync(sub, { recursive: true });
		const bare = join(root, "bare.git");
		mkdirSync(bare, { recursive: true });
		runGit(["init", "--bare", "-q"], bare);
		const file = join(root, "some-file.txt");
		writeFileSync(file, "x", "utf8");

		expect(validateGitRoot("relative/path")).toEqual({ ok: false, reason: "not_absolute" });
		expect(validateGitRoot(join(root, "missing-dir"))).toEqual({
			ok: false,
			reason: "not_found",
		});
		expect(validateGitRoot(file)).toEqual({ ok: false, reason: "not_a_directory" });
		expect(validateGitRoot(plain)).toEqual({ ok: false, reason: "not_a_git_repository" });
		expect(validateGitRoot(bare)).toEqual({ ok: false, reason: "not_a_git_repository" });
		expect(validateGitRoot(sub)).toEqual({ ok: false, reason: "not_repository_root" });

		const link = join(root, "repo-link");
		symlinkSync(repo, link);
		const viaLink = validateGitRoot(link);
		expect(viaLink.ok).toBe(true);
		if (viaLink.ok) {
			expect(viaLink.realPath).toBe(repo);
		}

		const worktree = join(root, "worktree");
		runGit(["worktree", "add", "-q", "-b", "wt-branch", worktree], repo);
		const viaWorktree = validateGitRoot(worktree);
		expect(viaWorktree.ok).toBe(true);

		expect(validateGitRoot(repo)).toMatchObject({ ok: true, realPath: repo });
	});

	test("git validation ignores GIT_DIR from the daemon environment", () => {
		const repo = makeRepo("git-env-repo");
		const previous = process.env.GIT_DIR;
		process.env.GIT_DIR = "/elsewhere";
		try {
			expect(validateGitRoot(repo)).toMatchObject({ ok: true, realPath: repo });
		} finally {
			if (previous === undefined) {
				delete process.env.GIT_DIR;
			} else {
				process.env.GIT_DIR = previous;
			}
		}
	});

	test("branch names reject option-like, reflog and malformed refs", () => {
		expect(isValidBranchName("@{-1}")).toBe(false);
		expect(isValidBranchName("-x")).toBe(false);
		expect(isValidBranchName("bad..name")).toBe(false);
		expect(isValidBranchName("feature/x")).toBe(true);
	});

	test("invalid path returns 400 with reason and writes nothing", async () => {
		const plain = join(testRoot(), "plain-http");
		mkdirSync(plain, { recursive: true });
		await withComposedDaemon(async (daemon) => {
			const response = await authedPost(daemon, "/api/projects", {
				name: "bad",
				rootPath: plain,
			});
			expect(response.status).toBe(400);
			const body = (await response.json()) as {
				error: string;
				message: string;
				reason: string;
			};
			expect(body.error).toBe("invalid_project_path");
			expect(body.reason).toBe("not_a_git_repository");
			expect(body.message).not.toContain(plain);
			expect(projectRows(daemon)).toEqual([]);
			expect(auditRows(daemon)).toEqual([]);
		});
	});

	test("name, branch and policy field violations return invalid_request with field path", async () => {
		const repo = makeRepo("field-repo");
		await withComposedDaemon(async (daemon) => {
			const invalidBodies: Array<{ body: Record<string, unknown>; field: string }> = [
				{ body: { name: "", rootPath: repo }, field: "name" },
				{ body: { name: "   ", rootPath: repo }, field: "name" },
				{ body: { name: "a".repeat(161), rootPath: repo }, field: "name" },
				{ body: { name: "bad\u0007name", rootPath: repo }, field: "name" },
				{ body: { name: "ok", rootPath: repo, defaultBranch: "@{-1}" }, field: "defaultBranch" },
				{ body: { name: "ok", rootPath: repo, defaultBranch: "-x" }, field: "defaultBranch" },
				{ body: { name: "ok", rootPath: repo, defaultBranch: "bad..name" }, field: "defaultBranch" },
				{ body: { name: "ok", rootPath: repo, approvalPolicy: "bogus" }, field: "approvalPolicy" },
				{ body: { name: "ok", rootPath: repo, extra: true }, field: "extra" },
			];
			for (const entry of invalidBodies) {
				const response = await authedPost(daemon, "/api/projects", entry.body);
				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					issues: Array<{ path: string }>;
				};
				expect(body.error).toBe("invalid_request");
				expect(body.issues.some((issue) => issue.path === entry.field)).toBe(true);
			}
			expect(projectRows(daemon)).toEqual([]);
			expect(auditRows(daemon)).toEqual([]);

			const accepted = await authedPost(daemon, "/api/projects", {
				name: "feature-branch",
				rootPath: repo,
				defaultBranch: "feature/x",
			});
			expect(accepted.status).toBe(201);
		});
	});

	test("symlinked repo and git worktree are accepted and stored at the realpath", async () => {
		const repo = makeRepo("symlink-target");
		const link = join(testRoot(), "symlink-project-link");
		symlinkSync(repo, link);
		const worktree = join(testRoot(), "linked-worktree");
		runGit(["worktree", "add", "-q", "-b", "wt2", worktree], repo);
		await withComposedDaemon(async (daemon) => {
			const viaLink = await authedPost(daemon, "/api/projects", {
				name: "symlinked",
				rootPath: link,
			});
			expect(viaLink.status).toBe(201);
			const linkBody = (await viaLink.json()) as { project: { rootPath: string } };
			expect(linkBody.project.rootPath).toBe(repo);

			const viaWorktree = await authedPost(daemon, "/api/projects", {
				name: "worktree",
				rootPath: worktree,
			});
			expect(viaWorktree.status).toBe(201);
			const wtBody = (await viaWorktree.json()) as {
				project: { rootPath: string; approvalPolicy: string };
			};
			expect(wtBody.project.rootPath).toBe(realpathSync(worktree));
		});
	});

	test("duplicate name and duplicate path return 409 and write nothing", async () => {
		const repoA = makeRepo("dup-a");
		const repoB = makeRepo("dup-b");
		const linkA = join(testRoot(), "dup-a-link");
		symlinkSync(repoA, linkA);
		await withComposedDaemon(async (daemon) => {
			const first = await authedPost(daemon, "/api/projects", {
				name: "alpha",
				rootPath: repoA,
			});
			expect(first.status).toBe(201);
			const auditsBefore = auditRows(daemon).length;

			const duplicateName = await authedPost(daemon, "/api/projects", {
				name: "alpha",
				rootPath: repoB,
			});
			expect(duplicateName.status).toBe(409);
			expect(((await duplicateName.json()) as { error: string }).error).toBe(
				"project_name_taken",
			);

			const duplicatePath = await authedPost(daemon, "/api/projects", {
				name: "beta",
				rootPath: repoA,
			});
			expect(duplicatePath.status).toBe(409);
			expect(((await duplicatePath.json()) as { error: string }).error).toBe(
				"project_path_taken",
			);

			const duplicateAlias = await authedPost(daemon, "/api/projects", {
				name: "gamma",
				rootPath: linkA,
			});
			expect(duplicateAlias.status).toBe(409);
			expect(((await duplicateAlias.json()) as { error: string }).error).toBe(
				"project_path_taken",
			);

			expect(projectRows(daemon).length).toBe(1);
			expect(auditRows(daemon).length).toBe(auditsBefore);
		});
	});
});

describe("transaction seam", () => {
	test("an injected throw after the project insert leaves no project and one failed audit row", () => {
		const repo = makeRepo("throw-repo");
		const { store, service } = setupDirectService(() => new Date("2026-12-29T12:00:00.000Z"));
		try {
			expect(() =>
				service.register(
					{ name: "boom", rootPath: repo },
					{
						afterInsert: () => {
							throw new Error("injected");
						},
					},
				),
			).toThrow("injected");
			expect(
				store.sqlite.query("SELECT count(*) AS count FROM project;").get() as {
					count: number;
				},
			).toEqual({ count: 0 });
			const rows = store.sqlite
				.query("SELECT outcome, action, origin, grant_id FROM effect_audit;")
				.all() as Array<Record<string, unknown>>;
			expect(rows).toEqual([
				{ outcome: "failed", action: "project.register", origin: "operator", grant_id: null },
			]);
			const created = service.register({ name: "boom", rootPath: repo });
			expect(created.id.startsWith("prj_")).toBe(true);
			const after = store.sqlite
				.query("SELECT outcome FROM effect_audit ORDER BY created_at;")
				.all() as Array<{ outcome: string }>;
			expect(after.map((row) => row.outcome).toSorted()).toEqual(["completed", "failed"]);
		} finally {
			store.sqlite.close();
		}
	});

	test("two owner facades in one TxScope roll back together and afterCommit never runs", () => {
		const repo = makeRepo("two-owner-repo");
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const { store, authority } = setupDirectService(() => fixed);
		const repository = createProjectRepository();
		let afterCommitRan = false;
		const record: NewProject = {
			id: "prj_two_owner",
			name: "two-owner",
			rootPath: repo,
			rootIdentity: expectedRootIdentity(repo),
			defaultBranch: "main",
			approvalPolicy: "ask",
			createdAt: fixed.toISOString(),
		};
		try {
			expect(() =>
				unitOfWork(store, (tx) => {
					tx.afterCommit(() => {
						afterCommitRan = true;
					});
					authority.run(
						"project.register",
						{ origin: "operator", projectId: record.id },
						(ctx, ctxTx) => {
							repository.insert(ctx, ctxTx, record);
						},
						tx,
					);
					throw new Error("rollback now");
				}),
			).toThrow("rollback now");
			expect(afterCommitRan).toBe(false);
			expect(
				store.sqlite.query("SELECT count(*) AS count FROM project;").get() as {
					count: number;
				},
			).toEqual({ count: 0 });
			const rows = store.sqlite
				.query("SELECT outcome FROM effect_audit;")
				.all() as Array<{ outcome: string }>;
			expect(rows.map((row) => row.outcome)).toEqual(["failed"]);
		} finally {
			store.sqlite.close();
		}
	});

	test("afterCommit callbacks run only after the outermost commit", () => {
		const { store, service } = setupDirectService(() => new Date("2026-12-29T12:00:00.000Z"));
		const repo = makeRepo("commit-repo");
		try {
			let committed = false;
			const result = unitOfWork(store, (tx) => {
				tx.afterCommit(() => {
					committed = true;
				});
				return tx.db !== undefined;
			});
			expect(result).toBe(true);
			expect(committed).toBe(true);
			service.register({ name: "commit", rootPath: repo });
		} finally {
			store.sqlite.close();
		}
	});

	test("unknown operation and disallowed origin write a refused row and call nothing", () => {
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const { store, authority } = setupDirectService(() => fixed);
		try {
			let called = false;
			expect(() =>
				authority.run(
					"not.real",
					{ origin: "operator" },
					() => {
						called = true;
					},
					undefined,
				),
			).toThrow();
			expect(called).toBe(false);
			expect(() =>
				authority.run(
					"project.register",
					{ origin: "session", projectId: "prj_1" },
					() => {
						called = true;
					},
					undefined,
				),
			).toThrow();
			expect(called).toBe(false);
			const rows = authority.listEffects();
			const reasons = rows.map((row) => `${row.outcome}:${row.reason}`).toSorted();
			expect(reasons).toEqual([
				"refused:origin_not_allowed",
				"refused:unknown_operation",
			]);
		} finally {
			store.sqlite.close();
		}
	});

	test("a refusal inside an outer transaction writes its refused row after rollback", () => {
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const { store, authority } = setupDirectService(() => fixed);
		try {
			let called = false;
			expect(() =>
				unitOfWork(store, (tx) =>
					authority.run(
						"project.register",
						{ origin: "session" },
						() => {
							called = true;
							return 1;
						},
						tx,
					),
				),
			).toThrow();
			expect(called).toBe(false);
			const rows = authority.listEffects();
			expect(rows.map((row) => `${row.outcome}:${row.reason}`)).toEqual([
				"refused:origin_not_allowed",
			]);
		} finally {
			store.sqlite.close();
		}
	});

	test("a swallowed failure inside an outer transaction rolls back its savepoint and writes one failed row after commit", () => {
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const { store, authority } = setupDirectService(() => fixed);
		const repo = makeRepo("swallow-repo");
		const repository = createProjectRepository();
		const record: NewProject = {
			id: "prj_swallow",
			name: "swallow",
			rootPath: repo,
			rootIdentity: expectedRootIdentity(repo),
			defaultBranch: "main",
			approvalPolicy: "ask",
			createdAt: fixed.toISOString(),
		};
		try {
			let caught: unknown = null;
			unitOfWork(store, (tx) => {
				try {
					authority.run(
						"project.register",
						{ origin: "operator", projectId: record.id },
						(ctx, ctxTx) => {
							repository.insert(ctx, ctxTx, record);
							throw new AppError("invalid_request", "inner boom", 400);
						},
						tx,
					);
				} catch (error) {
					caught = error;
				}
			});
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("invalid_request");
			expect(
				store.sqlite.query("SELECT count(*) AS count FROM project;").get() as {
					count: number;
				},
			).toEqual({ count: 0 });
			const rows = store.sqlite
				.query("SELECT outcome, action, reason FROM effect_audit;")
				.all() as Array<Record<string, unknown>>;
			expect(rows).toEqual([
				{ outcome: "failed", action: "project.register", reason: "invalid_request" },
			]);
		} finally {
			store.sqlite.close();
		}
	});

	test("a failing afterRollback audit hook is reported without masking the original AppError", () => {
		const fixed = new Date("2026-12-29T12:00:00.000Z");
		const logs: string[] = [];
		const { store, authority } = setupDirectService(() => fixed, (line) => logs.push(line));
		try {
			store.sqlite.exec(
				"CREATE TRIGGER block_failed_audit BEFORE INSERT ON effect_audit WHEN NEW.outcome = 'failed' BEGIN SELECT RAISE(ABORT, 'audit hook blocked'); END;",
			);
			const original = new AppError("invalid_request", "boom", 400);
			let caught: unknown = null;
			try {
				authority.run("project.register", { origin: "operator", projectId: "prj_hook" }, () => {
					throw original;
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe(original);
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("invalid_request");
			expect(logs.some((line) => line.startsWith("audit_hook_failed:"))).toBe(true);
			expect(authority.listEffects().some((row) => row.outcome === "failed")).toBe(false);
		} finally {
			store.sqlite.close();
		}
	});
});
