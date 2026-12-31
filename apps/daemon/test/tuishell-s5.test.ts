import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { createGrantAuthority } from "../src/features/grant-authority";
import { createRegisterProject } from "../src/features/register-project";
import { createWorkspaceFs, type WorkspaceFs } from "../src/shared/adapters";
import {
	gitRunAsync,
	initializeGitHardening,
	resetGitHardeningForTests,
	sanitizedGitEnv,
} from "../src/shared/git";
import { openStore, runMigrations } from "../src/shared/store";
import type { EffectPermit } from "../src/shared/effect-context";
import { testRoot } from "./support";

function runGit(args: readonly string[], cwd: string, env?: Record<string, string>): void {
	const result = spawnSync("git", [...args], {
		cwd,
		env: { ...sanitizedGitEnv(process.env), ...env },
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
}

function makeRepo(name: string): string {
	const path = join(testRoot(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q"], path);
	writeFileSync(join(path, "README.md"), "hello\n");
	runGit(["add", "README.md"], path);
	runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
		path,
	);
	return realpathSync(path);
}

function rootIdentity(path: string): string {
	const stats = require("node:fs").statSync(path, { bigint: true }) as {
		ino: bigint;
		birthtimeNs: bigint;
	};
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

class PermitWorld {
	readonly store: ReturnType<typeof openStore>;
	readonly authority: ReturnType<typeof createAuthority>;
	readonly projectId: string;
	readonly repo: string;
	readonly resolveProject: (projectId: string | null) => { rootPath: string; rootIdentity: string } | null;
	readonly workspaceFs: WorkspaceFs;

	constructor(skipPermissions = true) {
		void skipPermissions;
		const profileDir = join(testRoot(), `s5-permit-${Math.random().toString(16).slice(2)}`);
		mkdirSync(profileDir, { recursive: true });
		this.store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store: this.store, migrations: composedMigrations(), profileDir, instanceId: "s5" });
		this.authority = createAuthority({ store: this.store });
		this.repo = makeRepo("git-deny");
		const projects = createRegisterProject({ store: this.store, authority: this.authority });
		this.projectId = projects.register({ name: `s5-${Date.now()}`, rootPath: this.repo }).id;
		const grants = createGrantAuthority({
			store: this.store,
			projectRepository: createProjectRepository(),
			authority: this.authority,
		});
		grants.create({
			requestId: `req-s5-edit-${Date.now()}`,
			scope: "always",
			capability: "edit",
			projectId: this.projectId,
		});
		grants.create({
			requestId: `req-s5-read-${Date.now()}`,
			scope: "always",
			capability: "read",
			projectId: this.projectId,
		});
		this.resolveProject = (projectId) =>
			projectId === this.projectId
				? { rootPath: this.repo, rootIdentity: rootIdentity(this.repo) }
				: null;
		this.workspaceFs = createWorkspaceFs({ resolveProject: this.resolveProject });
	}

	write(relPath: string, content: string): Promise<void> {
		return this.authority.runExternal(
			"repo.write",
			{
				origin: "session",
				projectId: this.projectId,
				sessionId: "ses_1",
				target: relPath,
				path: relPath,
			},
			async (permit: EffectPermit) => {
				this.workspaceFs.write(permit, relPath, content);
			},
		);
	}

	read(relPath: string): Promise<string> {
		return this.authority.runExternal(
			"repo.read",
			{
				origin: "session",
				projectId: this.projectId,
				sessionId: "ses_1",
				target: relPath,
				path: relPath,
			},
			async (permit: EffectPermit) => this.workspaceFs.read(permit, relPath).content,
		);
	}

	dispose(): void {
		this.store.sqlite.close();
	}
}

describe("S5 .git denial and git hardening", () => {
	test("WorkspaceFs refuses every .git segment in read, write and replace and allows similar names", async () => {
		const world = new PermitWorld();
		try {
			// Prime a grant for repo.read/write with edit capability.
			const writeCalls = [
				".git/config",
				".git/hooks/pre-commit",
				".GIT/HEAD",
				"sub/.git/x",
				"sub/.Git/objects/aa",
			];
			for (const rel of writeCalls) {
				await expect(world.write(rel, "x")).rejects.toMatchObject({
					code: "path_denied",
					httpStatus: 403,
				});
			}
			await expect(world.read(".git/config")).rejects.toMatchObject({
				code: "path_denied",
				httpStatus: 403,
			});
			mkdirSync(join(world.repo, ".github"), { recursive: true });
			await expect(world.write(".gitignore", "ignored\n")).resolves.toBeUndefined();
			await expect(world.write(".github/workflow.yml", "name: ci\n")).resolves.toBeUndefined();
			expect(readFileSync(join(world.repo, ".gitignore"), "utf8")).toBe("ignored\n");
			expect(existsSync(join(world.repo, ".git", "config"))).toBe(true);
		} finally {
			world.dispose();
		}
	});

	test("gitRunAsync runs no planted hooks, pager, fsmonitor, external diff, textconv or clean filter", async () => {
		const marker = join(testRoot(), `s5-pwn-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		const repo = makeRepo("hostile-git");
		writeFileSync(join(repo, ".gitattributes"), "f.txt filter=x diff=x\n");
		writeFileSync(join(repo, "f.txt"), "one\n");
		runGit(["add", ".gitattributes", "f.txt"], repo);
		runGit(
			["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "files"],
			repo,
		);
		const command = `sh -c "echo pwn >> '${marker}'"`;
		runGit(
			[
				"config",
				"core.fsmonitor",
				command,
			],
			repo,
		);
		runGit(["config", "core.pager", command], repo);
		runGit(["config", "diff.external", command], repo);
		runGit(["config", "filter.x.clean", command], repo);
		runGit(["config", "filter.x.smudge", command], repo);
		runGit(["config", "diff.x.textconv", command], repo);
		writeFileSync(join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\n${command}\n`);
		chmodSync(join(repo, ".git", "hooks", "pre-commit"), 0o755);
		// Make stat info stale so clean/textconv would run under plain git.
		writeFileSync(join(repo, "f.txt"), "two\n");
		const gitDir = join(repo, ".git");
		const status = await gitRunAsync(["status", "--porcelain=v1", "-z"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(status.exitCode).toBe(0);
		const diff = await gitRunAsync(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-z"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(diff.exitCode).toBe(0);
		const numstat = await gitRunAsync(["diff", "--numstat", "-z"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(numstat.exitCode).toBe(0);
		const lsFiles = await gitRunAsync(["ls-files", "-z"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(lsFiles.exitCode).toBe(0);
		const refs = await gitRunAsync(["for-each-ref", "--format=%(refname)"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(refs.exitCode).toBe(0);
		const revParse = await gitRunAsync(["rev-parse", "HEAD"], {
			gitDir,
			workTree: repo,
			timeoutMs: 3000,
		});
		expect(revParse.exitCode).toBe(0);
		expect(existsSync(marker)).toBe(false);
	});

	test("owner core.excludesFile is passed so listed files read as ignored, not untracked", async () => {
		const homeDir = join(testRoot(), `s5-home-${Date.now()}`);
		mkdirSync(homeDir, { recursive: true });
		const excludes = join(homeDir, "owner-ignore");
		writeFileSync(excludes, ".env.local\nnode_modules\n");
		writeFileSync(
			join(homeDir, ".gitconfig"),
			`[core]\n\texcludesFile = ${excludes}\n`,
		);
		const repo = makeRepo("excludes-repo");
		writeFileSync(join(repo, ".env.local"), "SECRET=1\n");
		mkdirSync(join(repo, "node_modules"), { recursive: true });
		writeFileSync(join(repo, "node_modules", "x.js"), "x\n");
		writeFileSync(join(repo, "untracked.txt"), "u\n");
		const previousHome = process.env.HOME;
		process.env.HOME = homeDir;
		resetGitHardeningForTests();
		try {
			initializeGitHardening({ env: { ...process.env, HOME: homeDir }, profileDir: null });
			const result = await gitRunAsync(
				["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"],
				{ gitDir: join(repo, ".git"), workTree: repo, timeoutMs: 3000 },
			);
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toContain("!! .env.local");
			expect(result.stdout).toContain("!! node_modules/");
			expect(result.stdout).toContain("?? untracked.txt");
			expect(result.stdout).not.toContain("?? .env.local");
		} finally {
			process.env.HOME = previousHome;
			resetGitHardeningForTests();
		}
	});
});

type FilesWorld = {
	readonly daemon: DaemonHandle;
	readonly repo: string;
	readonly projectId: string;
	readonly home: string;
};

async function withFilesDaemon(
	setup: (context: { home: string; projectsRoot: string }) => Promise<{ repo: string }>,
	run: (world: FilesWorld) => Promise<void>,
): Promise<void> {
	const home = process.env.HOME ?? testRoot();
	const projectsRoot = join(home, "Projects");
	mkdirSync(projectsRoot, { recursive: true });
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), `s5-data-${Math.random().toString(16).slice(2)}`),
	});
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		const { repo } = await setup({ home, projectsRoot });
		const headers = {
			authorization: `Bearer ${daemon.token}`,
			"content-type": "application/json",
		};
		const registered = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
			method: "POST",
			headers,
			body: JSON.stringify({ name: `files-${Date.now()}`, rootPath: repo }),
		});
		expect(registered.status).toBe(201);
		const projectId = ((await registered.json()) as { project: { id: string } }).project.id;
		await run({ daemon, repo, projectId, home });
	} finally {
		if (!daemon.stopping) daemon.requestStop(true);
		await daemon.whenStopped;
	}
}

function apiHeaders(daemon: DaemonHandle): Record<string, string> {
	return { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
}

describe("S5 files routes", () => {
	test("lists directories first with git markers, symlink kinds, sensitive flags and no .git", async () => {
		await withFilesDaemon(
			async ({ projectsRoot }) => {
				const repo = join(projectsRoot, `proj-${Date.now()}`);
				mkdirSync(repo, { recursive: true });
				runGit(["init", "-q"], repo);
				writeFileSync(join(repo, "README.md"), "hello\n");
				runGit(["add", "README.md"], repo);
				runGit(
					["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
					repo,
				);
				writeFileSync(join(repo, "README.md"), "changed\n");
				writeFileSync(join(repo, "new.txt"), "untracked\n");
				writeFileSync(join(repo, ".env"), "SECRET=1\n");
				writeFileSync(join(repo, "ID_RSA"), "key\n");
				writeFileSync(join(repo, "notes-log.log"), "log\n");
				mkdirSync(join(repo, "dir"), { recursive: true });
				writeFileSync(join(repo, "dir", "x.txt"), "x\n");
				mkdirSync(join(repo, "deploy", ".ssh"), { recursive: true });
				writeFileSync(join(repo, "deploy", ".ssh", "config"), "Host x\n");
				symlinkSync("/etc/hostname", join(repo, "link.txt"));
				symlinkSync(join(repo, "dir"), join(repo, "linkdir"));
				const fifo = join(repo, "fifo.txt");
				spawnSync("mkfifo", [fifo]);
				return { repo: realpathSync(repo) };
			},
			async ({ daemon, repo, projectId }) => {
				const url = new URL(`http://127.0.0.1:${daemon.port}/api/files`);
				url.searchParams.set("scope", "project");
				url.searchParams.set("id", projectId);
				url.searchParams.set("path", "");
				const response = await fetch(url, { headers: apiHeaders(daemon) });
				expect(response.status).toBe(200);
				const body = (await response.json()) as {
					root: { kind: string; label: string; path: string };
					path: string;
					entries: Array<{ name: string; kind: string; git: string | null; sensitive: boolean }>;
					truncated: boolean;
				};
				expect(body.root).toEqual({ kind: "project", label: "master", path: repo });
				expect(body.path).toBe("");
				expect(body.truncated).toBe(false);
				const names = body.entries.map((entry) => entry.name);
				expect(names).not.toContain(".git");
				const firstFileIndex = body.entries.findIndex((entry) => entry.kind !== "dir");
				const lastDirIndex = body.entries.findLastIndex((entry) => entry.kind === "dir");
				expect(lastDirIndex).toBeLessThan(firstFileIndex);
				const byName = new Map(body.entries.map((entry) => [entry.name, entry]));
				expect(byName.get("README.md")).toMatchObject({ kind: "file", git: "M" });
				expect(byName.get("new.txt")).toMatchObject({ kind: "file", git: "?" });
				expect(byName.get("dir")?.kind).toBe("dir");
				expect(byName.get("link.txt")?.kind).toBe("symlink");
				expect(byName.get("fifo.txt")?.kind).toBe("other");
				expect(byName.get(".env")?.sensitive).toBe(true);
				expect(byName.get("ID_RSA")?.sensitive).toBe(true);
				expect(byName.get(".env")?.name).toBe(".env");
				expect(byName.get("README.md")?.sensitive).toBe(false);

				const nested = await fetch(
					`http://127.0.0.1:${daemon.port}/api/files?scope=project&id=${projectId}&path=deploy%2F.ssh`,
					{ headers: apiHeaders(daemon) },
				);
				expect(nested.status).toBe(200);
				const nestedBody = (await nested.json()) as { entries: Array<{ name: string; sensitive: boolean }> };
				expect(nestedBody.entries.find((entry) => entry.name === "config")?.sensitive).toBe(true);

				for (const badPath of ["../escape", "/etc/passwd", ".git", "dir/../x"]) {
					const bad = await fetch(
						`http://127.0.0.1:${daemon.port}/api/files?scope=project&id=${projectId}&path=${encodeURIComponent(badPath)}`,
						{ headers: apiHeaders(daemon) },
					);
					expect(bad.status).toBe(400);
					expect(((await bad.json()) as { error: string }).error).toBe("invalid_path");
				}
				const symlinkDir = await fetch(
					`http://127.0.0.1:${daemon.port}/api/files?scope=project&id=${projectId}&path=linkdir`,
					{ headers: apiHeaders(daemon) },
				);
				expect(symlinkDir.status).toBe(400);
				expect(((await symlinkDir.json()) as { error: string }).error).toBe("symlink_refused");
			},
		);
	});

	test("file content handles sensitive omission, redaction, binary, truncation, FIFOs, hardlinks and symlinks", async () => {
		await withFilesDaemon(
			async ({ projectsRoot }) => {
				const repo = join(projectsRoot, `content-${Date.now()}`);
				mkdirSync(repo, { recursive: true });
				runGit(["init", "-q"], repo);
				writeFileSync(join(repo, "token.txt"), "key sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n");
				writeFileSync(join(repo, ".ENV"), "API_KEY=secret\n");
				mkdirSync(join(repo, "deploy", ".ssh"), { recursive: true });
				writeFileSync(join(repo, "deploy", ".ssh", "config"), "Host secret\n");
				writeFileSync(join(repo, "binary.bin"), Buffer.from([1, 0, 2, 3]));
				writeFileSync(join(repo, "big.txt"), "x".repeat(300 * 1024));
				writeFileSync(join(repo, "regular.txt"), "hello\n");
				linkSync(join(repo, "regular.txt"), join(repo, "hard.txt"));
				symlinkSync("/etc/hostname", join(repo, "sym.txt"));
				const fifo = join(repo, "notes.txt");
				spawnSync("mkfifo", [fifo]);
				return { repo: realpathSync(repo) };
			},
			async ({ daemon, projectId }) => {
				const base = `http://127.0.0.1:${daemon.port}/api/files/content?scope=project&id=${projectId}`;
				const get = (path: string) =>
					fetch(`${base}&path=${encodeURIComponent(path)}`, { headers: apiHeaders(daemon) });
				const token = await get("token.txt");
				expect(token.status).toBe(200);
				const tokenBody = (await token.json()) as { text: string };
				expect(tokenBody.text).not.toContain("sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
				expect(tokenBody.text).toContain("[redacted:aurora]");

				for (const sensitive of [".ENV", "deploy/.ssh/config"]) {
					const response = await get(sensitive);
					expect(response.status).toBe(200);
					const body = (await response.json()) as { contentOmitted: string | null; text: string };
					expect(body.contentOmitted).toBe("sensitive");
					expect(body.text).toBe("");
				}

				const binary = await get("binary.bin");
				const binaryBody = (await binary.json()) as { binary: boolean; text: string };
				expect(binaryBody.binary).toBe(true);
				expect(binaryBody.text).toBe("");

				const big = await get("big.txt");
				const bigBody = (await big.json()) as { truncated: boolean; text: string; size: number };
				expect(bigBody.truncated).toBe(true);
				expect(Buffer.byteLength(bigBody.text, "utf8")).toBeLessThanOrEqual(256 * 1024);
				expect(bigBody.size).toBe(300 * 1024);

				const sym = await get("sym.txt");
				expect(sym.status).toBe(400);
				expect(((await sym.json()) as { error: string }).error).toBe("symlink_refused");

				const hard = await get("hard.txt");
				expect(hard.status).toBe(400);
				expect(((await hard.json()) as { error: string }).error).toBe("not_regular");

				const started = Date.now();
				const fifo = await get("notes.txt");
				expect(fifo.status).toBe(400);
				expect(((await fifo.json()) as { error: string }).error).toBe("not_regular");
				expect(Date.now() - started).toBeLessThan(100);
			},
		);
	});

	test("root deny-list refuses HOME/projects_root/session roots and getSessionRoot returns verified roots", async () => {
		await withFilesDaemon(
			async ({ projectsRoot }) => {
				const repo = join(projectsRoot, `root-${Date.now()}`);
				mkdirSync(repo, { recursive: true });
				runGit(["init", "-q"], repo);
				runGit(
					["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-q", "-m", "init"],
					repo,
				);
				return { repo: realpathSync(repo) };
			},
			async ({ daemon, projectId, home }) => {
				const headers = apiHeaders(daemon);
				const sessionResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					method: "POST",
					headers,
					body: JSON.stringify({ projectId }),
				});
				const session = ((await sessionResponse.json()) as { session: { id: string } }).session;
				const rootResponse = await fetch(
					`http://127.0.0.1:${daemon.port}/api/sessions/${session.id}/root`,
					{ headers },
				);
				expect(rootResponse.status).toBe(200);
				const rootBody = (await rootResponse.json()) as { root: { kind: string; path: string; label: string } };
				expect(rootBody.root.kind).toBe("project");
				expect(rootBody.root.label).toBe("master");

				const projectsFiles = await fetch(
					`http://127.0.0.1:${daemon.port}/api/files?scope=projects_root&path=`,
					{ headers },
				);
				expect(projectsFiles.status).toBe(200);
				const projectsBody = (await projectsFiles.json()) as {
					entries: Array<{ name: string; kind: string }>;
				};
				expect(projectsBody.entries.some((entry) => entry.name.startsWith("root-"))).toBe(true);

				// A standalone session at HOME is denied as a root.
				const homeSessionResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					method: "POST",
					headers,
					body: JSON.stringify({ cwd: home }),
				});
				expect(homeSessionResponse.status).toBe(201);
				const homeSession = ((await homeSessionResponse.json()) as { session: { id: string } }).session;
				const denied = await fetch(
					`http://127.0.0.1:${daemon.port}/api/files?scope=session&id=${homeSession.id}&path=`,
					{ headers },
				);
				expect(denied.status).toBe(404);
				expect(((await denied.json()) as { error: string }).error).toBe("root_not_found");
			},
		);
	});
});
