import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
	writeSync as rawWriteSync,
} from "node:fs";
import { join } from "node:path";
import { composedMigrations } from "../src/app/compose";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { createGrantAuthority } from "../src/features/grant-authority";
import { createRegisterProject } from "../src/features/register-project";
import {
	createWorkspaceFs,
	type ProjectRootResolver,
} from "../src/shared/adapters";
import type { EffectPermit } from "../src/shared/effect-context";
import { sanitizedGitEnv } from "../src/shared/git";
import {
	openStore,
	runInSavepoint,
	runMigrations,
	unitOfWork,
	type Store,
} from "../src/shared/store";
import { testRoot } from "./support";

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

function makeRepo(name: string): string {
	const path = join(testRoot(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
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

function openWorld(): {
	readonly store: Store;
	readonly authority: ReturnType<typeof createAuthority>;
	readonly projectId: string;
	readonly repo: string;
	readonly resolveProject: ProjectRootResolver;
} {
	const profileDir = join(testRoot(), `s0-profile-${Date.now()}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({
		store,
		migrations: composedMigrations(),
		profileDir,
		instanceId: "s0",
	});
	const authority = createAuthority({ store });
	const repo = makeRepo("repo");
	const projectService = createRegisterProject({ store, authority });
	const project = projectService.register({ name: "s0-project", rootPath: repo });
	const grantService = createGrantAuthority({
		store,
		projectRepository: createProjectRepository(),
		authority,
	});
	grantService.create({
		requestId: "req-s0-read-0001",
		scope: "always",
		capability: "read",
		projectId: project.id,
	});
	grantService.create({
		requestId: "req-s0-edit-0001",
		scope: "always",
		capability: "edit",
		projectId: project.id,
	});
	const rootStats = statSync(repo, { bigint: true });
	const rootIdentity =
		rootStats.birthtimeNs === 0n
			? String(rootStats.ino)
			: `${rootStats.ino}:${rootStats.birthtimeNs}`;
	const resolveProject: ProjectRootResolver = (projectId) =>
		projectId === project.id ? { rootPath: repo, rootIdentity } : null;
	return { store, authority, projectId: project.id, repo, resolveProject };
}

async function withWritePermit<T>(
	world: ReturnType<typeof openWorld>,
	path: string,
	fn: (permit: EffectPermit) => T,
): Promise<T> {
	return world.authority.runExternal(
		"repo.write",
		{
			origin: "session",
			projectId: world.projectId,
			sessionId: "ses_1",
			target: path,
			path,
		},
		async (permit) => fn(permit),
	);
}

async function withReadPermit<T>(
	world: ReturnType<typeof openWorld>,
	path: string,
	fn: (permit: EffectPermit) => T,
): Promise<T> {
	return world.authority.runExternal(
		"repo.read",
		{
			origin: "session",
			projectId: world.projectId,
			sessionId: "ses_1",
			target: path,
			path,
		},
		async (permit) => fn(permit),
	);
}

describe("S0 workspace replacement", () => {
	test("read and write reject a FIFO quickly without blocking", async () => {
		const world = openWorld();
		try {
			const fifoPath = join(world.repo, "pipe.fifo");
			const result = spawnSync("mkfifo", [fifoPath]);
			expect(result.status).toBe(0);
			const workspaceFs = createWorkspaceFs({ resolveProject: world.resolveProject });
			const started = Date.now();
			await expect(
				withReadPermit(world, "pipe.fifo", (permit) => workspaceFs.read(permit, "pipe.fifo")),
			).rejects.toMatchObject({ code: "workspace_fs_error" });
			await expect(
				withWritePermit(world, "pipe.fifo", (permit) =>
					workspaceFs.replace(permit, "pipe.fifo", "x"),
				),
			).rejects.toMatchObject({ code: "workspace_fs_error" });
			expect(Date.now() - started).toBeLessThan(1000);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("replace refuses hard-linked targets and leaves the outside file untouched", async () => {
		const world = openWorld();
		try {
			const outside = join(testRoot(), "outside-secret.txt");
			writeFileSync(outside, "OWNER SECRET FILE\n");
			mkdirSync(world.repo, { recursive: true });
			linkSync(outside, join(world.repo, "linked.txt"));
			const workspaceFs = createWorkspaceFs({ resolveProject: world.resolveProject });
			await expect(
				withWritePermit(world, "linked.txt", (permit) =>
					workspaceFs.replace(permit, "linked.txt", "overwritten"),
				),
			).rejects.toMatchObject({ code: "workspace_target_hardlinked" });
			expect(readFileSync(outside, "utf8")).toBe("OWNER SECRET FILE\n");
		} finally {
			world.store.sqlite.close();
		}
	});

	test("replace writes every byte across short writes and replaces atomically", async () => {
		const world = openWorld();
		try {
			const workspaceFs = createWorkspaceFs({
				resolveProject: world.resolveProject,
				syscalls: {
					writeSync(fd, buffer, offset, length) {
						const chunk = Math.min(2, length);
						return rawWriteSync(fd, buffer, offset, chunk);
					},
				},
			});
			await withWritePermit(world, "short.txt", (permit) =>
				workspaceFs.replace(permit, "short.txt", "hello world"),
			);
			expect(readFileSync(join(world.repo, "short.txt"), "utf8")).toBe("hello world");
			expect(statSync(join(world.repo, "short.txt")).mode & 0o077).toBe(0);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("replace cleans up its temp file and preserves the original on a failed write", async () => {
		const world = openWorld();
		try {
			writeFileSync(join(world.repo, "keep.txt"), "original");
			const workspaceFs = createWorkspaceFs({
				resolveProject: world.resolveProject,
				syscalls: {
					writeSync() {
						return 0;
					},
				},
			});
			await expect(
				withWritePermit(world, "keep.txt", (permit) =>
					workspaceFs.replace(permit, "keep.txt", "new"),
				),
			).rejects.toMatchObject({ code: "workspace_fs_error" });
			expect(readFileSync(join(world.repo, "keep.txt"), "utf8")).toBe("original");
			expect(readdirSync(world.repo).filter((name) => name.startsWith(".aurora-tmp-"))).toEqual(
				[],
			);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("replace refuses a changed expected revision at both checks", async () => {
		const world = openWorld();
		try {
			writeFileSync(join(world.repo, "race.txt"), "start");
			const workspaceFs = createWorkspaceFs({ resolveProject: world.resolveProject });
			const first = await withReadPermit(world, "race.txt", (permit) =>
				workspaceFs.read(permit, "race.txt"),
			);
			writeFileSync(join(world.repo, "race.txt"), "concurrent");
			await expect(
				withWritePermit(world, "race.txt", (permit) =>
					workspaceFs.replace(permit, "race.txt", "mine", {
						expectedRevision: first.revision,
					}),
				),
			).rejects.toMatchObject({ code: "workspace_revision_conflict", httpStatus: 409 });
			expect(readFileSync(join(world.repo, "race.txt"), "utf8")).toBe("concurrent");
		} finally {
			world.store.sqlite.close();
		}
	});


	test("replace refuses a concurrent change discovered right before rename", async () => {
		const world = openWorld();
		try {
			const target = join(world.repo, "second-check.txt");
			writeFileSync(target, "start");
			const workspaceFs = createWorkspaceFs({
				resolveProject: world.resolveProject,
				syscalls: {
					writeSync(fd, buffer, offset, length) {
						writeFileSync(target, "changed-mid-write");
						return rawWriteSync(fd, buffer, offset, length);
					},
				},
			});
			const first = await withReadPermit(world, "second-check.txt", (permit) =>
				workspaceFs.read(permit, "second-check.txt"),
			);
			await expect(
				withWritePermit(world, "second-check.txt", (permit) =>
					workspaceFs.replace(permit, "second-check.txt", "mine", {
						expectedRevision: first.revision,
					}),
				),
			).rejects.toMatchObject({ code: "workspace_revision_conflict", httpStatus: 409 });
			expect(readFileSync(target, "utf8")).toBe("changed-mid-write");
			expect(readdirSync(world.repo).filter((name) => name.startsWith(".aurora-tmp-"))).toEqual(
				[],
			);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a failed rename leaves the original intact and removes the temp file", async () => {
		const world = openWorld();
		try {
			const target = join(world.repo, "rename-fail.txt");
			writeFileSync(target, "original");
			const workspaceFs = createWorkspaceFs({
				resolveProject: world.resolveProject,
				syscalls: {
					renameat() {
						return -1;
					},
				},
			});
			await expect(
				withWritePermit(world, "rename-fail.txt", (permit) =>
					workspaceFs.replace(permit, "rename-fail.txt", "new"),
				),
			).rejects.toMatchObject({ code: "workspace_fs_error" });
			expect(readFileSync(target, "utf8")).toBe("original");
			expect(readdirSync(world.repo).filter((name) => name.startsWith(".aurora-tmp-"))).toEqual(
				[],
			);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("openat2 ENOSYS refuses with 501 and writes nothing", async () => {
		const world = openWorld();
		try {
			const workspaceFs = createWorkspaceFs({
				resolveProject: world.resolveProject,
				syscalls: {
					openBeneath() {
						return { fd: -1, errno: 38 };
					},
				},
			});
			await expect(
				withWritePermit(world, "none.txt", (permit) =>
					workspaceFs.replace(permit, "none.txt", "x"),
				),
			).rejects.toMatchObject({ code: "workspace_fs_unsupported", httpStatus: 501 });
			expect(existsSync(join(world.repo, "none.txt"))).toBe(false);
		} finally {
			world.store.sqlite.close();
		}
	});
});

describe("S0 transaction hook containment", () => {
	test("released child hooks roll back with the parent and discarded commits never fire", () => {
		const world = openWorld();
		try {
			let fired = 0;
			unitOfWork(world.store, (tx) => {
				try {
					runInSavepoint(
						world.store,
						(child) => {
							child.afterCommit(() => {
								fired += 1;
							});
							throw new Error("inner rollback");
						},
						tx,
					);
				} catch {
					// The outer transaction swallows the inner failure.
				}
			});
			expect(fired).toBe(0);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("nested released hooks join the parent on release", () => {
		const world = openWorld();
		try {
			let fired = 0;
			unitOfWork(world.store, (tx) => {
				runInSavepoint(
					world.store,
					(child) => {
						child.afterCommit(() => {
							fired += 1;
						});
						runInSavepoint(
							world.store,
							(grandchild) => {
								grandchild.afterCommit(() => {
									fired += 10;
								});
							},
							child,
						);
					},
					tx,
				);
			});
			expect(fired).toBe(11);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("rolled-back child afterRollback hooks still fire after the outer commit", () => {
		const world = openWorld();
		try {
			let fired = 0;
			unitOfWork(world.store, (tx) => {
				try {
					runInSavepoint(
						world.store,
						(child) => {
							child.afterRollback(() => {
								fired += 1;
							});
							child.afterCommit(() => {
								fired += 100;
							});
							throw new Error("inner");
						},
						tx,
					);
				} catch {
					// swallow
				}
			});
			expect(fired).toBe(1);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("a throwing or rejecting afterCommit hook is reported and the rest still run", async () => {
		const world = openWorld();
		try {
			const errors: string[] = [];
			let second = false;
			const result = unitOfWork(
				world.store,
				(tx) => {
					tx.afterCommit(() => {
						throw new Error("sync boom");
					});
					tx.afterCommit(() => Promise.reject(new Error("async boom")));
					tx.afterCommit(() => {
						second = true;
					});
					return "committed";
				},
				{
					onHookError(error) {
						errors.push(error instanceof Error ? error.message : String(error));
					},
				},
			);
			expect(result).toBe("committed");
			expect(second).toBe(true);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(errors.some((message) => message.includes("sync boom"))).toBe(true);
			expect(errors.some((message) => message.includes("async boom"))).toBe(true);
			expect(errors.every((message) => message.startsWith("after_commit_hook_failed:"))).toBe(true);
		} finally {
			world.store.sqlite.close();
		}
	});
});
