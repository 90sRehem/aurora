import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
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
import { createRegisterProject } from "../src/features/register-project";
import { createPiSessionService } from "../src/features/pi-session";
import type { ProviderExecutor, StartTurnInput, TurnSink } from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { resetGitHardeningForTests, sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function runGit(args: readonly string[], cwd: string): void {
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
	const path = join(testRoot(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q", "-b", "main"], path);
	writeFileSync(join(path, ".gitignore"), ".env.local\nnode_modules\n");
	writeFileSync(join(path, "a.txt"), "one\n");
	writeFileSync(join(path, ".env"), "TRACKED_SECRET=base\nC=3\nD=4\nE=5\n");
	runGit(["add", ".gitignore", "a.txt", ".env"], path);
	runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
		path,
	);
	return realpathSync(path);
}

function api(daemon: DaemonHandle, path: string, init: RequestInit = {}): Promise<Response> {
	return fetch(`http://127.0.0.1:${daemon.port}${path}`, {
		...init,
		headers: {
			authorization: `Bearer ${daemon.token}`,
			"content-type": "application/json",
			...(init.headers === undefined ? {} : init.headers),
		},
	});
}

async function withDiffDaemon(
	options: { readonly wrapperGit?: boolean },
	run: (world: {
		readonly daemon: DaemonHandle;
		readonly repo: string;
		readonly projectId: string;
		readonly home: string;
	}) => Promise<void>,
): Promise<void> {
	const previousPath = process.env.PATH;
	const previousHome = process.env.HOME;
	const previousFob = process.env.AURORA_FOB_BIN;
	const home = join(testRoot(), `s7-home-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(join(home, ".aws"), { recursive: true });
	writeFileSync(join(home, ".aws", "credentials"), "aws_secret=1\n");
	let pathValue = previousPath ?? "/usr/local/bin:/usr/bin:/bin";
	let wrapper: string | null = null;
	if (options.wrapperGit === true) {
		const which = spawnSync("which", ["git"], { encoding: "utf8" });
		const realGit = which.stdout.trim();
		const bin = join(home, ".slow-bin");
		mkdirSync(bin, { recursive: true });
		wrapper = join(bin, "git");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "diff" ]; then sleep 10; fi\ndone\nexec ${realGit} "$@"\n`,
		);
		chmodSync(wrapper, 0o755);
		pathValue = `${bin}:${pathValue}`;
	}
	process.env.HOME = home;
	process.env.PATH = pathValue;
	process.env.AURORA_FOB_BIN = "";
	resetGitHardeningForTests();
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), `s7-data-${Math.random().toString(16).slice(2)}`),
		HOME: home,
	});
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		const repo = makeRepo("s7-repo");
		const registered = await api(daemon, "/api/projects", {
			method: "POST",
			body: JSON.stringify({ name: `s7-${Date.now()}`, rootPath: repo }),
		});
		expect(registered.status).toBe(201);
		const projectId = ((await registered.json()) as { project: { id: string } }).project.id;
		await run({ daemon, repo, projectId, home });
	} finally {
		if (!daemon.stopping) daemon.requestStop(true);
		await daemon.whenStopped;
		process.env.PATH = previousPath;
		process.env.HOME = previousHome;
		if (previousFob === undefined) delete process.env.AURORA_FOB_BIN;
		else process.env.AURORA_FOB_BIN = previousFob;
		resetGitHardeningForTests();
		void wrapper;
	}
}

describe("S7 hardened diff route and redaction", () => {
	test("lists tracked, untracked, sensitive, symlink, FIFO and binary files without leaking content", async () => {
		await withDiffDaemon({}, async ({ daemon, repo, projectId, home }) => {
			writeFileSync(join(repo, "a.txt"), "two\nchanged\n");
			writeFileSync(join(repo, ".env"), "TRACKED_SECRET=changed\n");
			writeFileSync(join(repo, ".env.local"), "LOCAL_SECRET=ignored\n");
			writeFileSync(
				join(repo, "secret.txt"),
				'"password": "hunter2"\npostgres://u:pw@db/x\nAPI_KEY=supersecret\n',
			);
			symlinkSync(join(home, ".aws", "credentials"), join(repo, "notes.txt"));
			spawnSync("mkfifo", [join(repo, "pipe")]);
			writeFileSync(join(repo, "bin.dat"), Buffer.from([1, 0, 2, 3]));
			const created = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId }),
			});
			expect(created.status).toBe(201);
			const session = ((await created.json()) as { session: { id: string } }).session;
			const started = Date.now();
			const response = await api(daemon, `/api/sessions/${session.id}/diff`);
			expect(response.status).toBe(200);
			expect(Date.now() - started).toBeLessThan(5000);
			const body = (await response.json()) as {
				files: Array<{
					path: string;
					status: string;
					added: number;
					removed: number;
					binary: boolean;
					contentOmitted: string | null;
				}>;
				unifiedDiff: string;
				truncated: boolean;
				worktreePath: string | null;
				root: { kind: string; path: string; label: string };
				base: { sha: string };
				head: { sha: string };
			};
			const byPath = new Map(body.files.map((file) => [file.path, file]));
			expect(byPath.get(".env.local")).toBeUndefined();
			expect(byPath.get("a.txt")).toMatchObject({ status: "M", added: 2, removed: 1 });
			expect(byPath.get(".env")).toMatchObject({
				status: "M",
				contentOmitted: "sensitive",
			});
			expect(byPath.get("secret.txt")).toMatchObject({
				status: "?",
				added: 3,
				contentOmitted: null,
			});
			expect(byPath.get("notes.txt")).toMatchObject({
				status: "?",
				contentOmitted: "symlink",
			});
			expect(byPath.get("pipe")).toMatchObject({
				status: "?",
				contentOmitted: "not_regular",
			});
			expect(byPath.get("bin.dat")).toMatchObject({ status: "?", binary: true });
			expect(body.unifiedDiff).toContain("+changed");
			expect(body.unifiedDiff).toContain('"password": "***"');
			expect(body.unifiedDiff).toContain("postgres://***@db/x");
			expect(body.unifiedDiff).toContain("API_KEY=***");
			expect(body.unifiedDiff).not.toContain("hunter2");
			expect(body.unifiedDiff).not.toContain("supersecret");
			expect(body.unifiedDiff).not.toContain("TRACKED_SECRET");
			expect(body.unifiedDiff).not.toContain("LOCAL_SECRET");
			expect(body.unifiedDiff).not.toContain("aws_secret");
			expect(body.base.sha.length).toBeGreaterThan(20);
			expect(body.head.sha.length).toBeGreaterThan(20);
			expect(body.root.kind).toBe("project");
		});
	});

	test("omits a renamed sensitive file from the file list and unified diff", async () => {
		await withDiffDaemon({}, async ({ daemon, repo, projectId }) => {
			runGit(["mv", ".env", "notes.txt"], repo);
			writeFileSync(
				join(repo, "notes.txt"),
				"TRACKED_SECRET=base\nC=3\nD=4\nE=5\nEXTRA=1\n",
			);
			const created = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId }),
			});
			expect(created.status).toBe(201);
			const session = ((await created.json()) as { session: { id: string } }).session;
			const response = await api(daemon, `/api/sessions/${session.id}/diff`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				files: Array<{
					path: string;
					status: string;
					added: number;
					removed: number;
					contentOmitted: string | null;
				}>;
				unifiedDiff: string;
			};
			const renamed = body.files.find((file) => file.path === "notes.txt");
			expect(renamed).toMatchObject({
				status: "R",
				added: 0,
				removed: 0,
				contentOmitted: "sensitive",
			});
			expect(body.files.find((file) => file.path === ".env")).toBeUndefined();
			expect(body.unifiedDiff).not.toContain("TRACKED_SECRET");
			expect(body.unifiedDiff).not.toContain("EXTRA=1");
			expect(body.unifiedDiff).not.toContain("C=3");
			expect(body.unifiedDiff).not.toContain("notes.txt");
		});
	});

	test("caps a two-hunk file keeping its header and earlier hunk and setting truncated", async () => {
		await withDiffDaemon({}, async ({ daemon, repo, projectId }) => {
			const baseLines: string[] = [];
			for (let index = 0; index < 3000; index += 1) {
				baseLines.push(`base line ${index}`);
			}
			writeFileSync(join(repo, "big.txt"), `${baseLines.join("\n")}\n`);
			runGit(["add", "big.txt"], repo);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "big"],
				repo,
			);
			const firstHunk: string[] = [];
			for (let index = 0; index < 250; index += 1) {
				firstHunk.push(`FIRST_HUNK_${String(index).padStart(3, "0")}_${"A".repeat(140)}`);
			}
			const secondHunk: string[] = [];
			for (let index = 0; index < 250; index += 1) {
				secondHunk.push(`SECOND_HUNK_${String(index).padStart(3, "0")}_${"B".repeat(140)}`);
			}
			const modified = [...baseLines];
			modified.splice(5, 1, ...firstHunk);
			modified.splice(2505, 1, ...secondHunk);
			writeFileSync(join(repo, "big.txt"), `${modified.join("\n")}\n`);
			const created = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId }),
			});
			expect(created.status).toBe(201);
			const session = ((await created.json()) as { session: { id: string } }).session;
			const response = await api(daemon, `/api/sessions/${session.id}/diff`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as { unifiedDiff: string; truncated: boolean };
			expect(body.truncated).toBe(true);
			expect(body.unifiedDiff.startsWith("diff --git a/big.txt b/big.txt")).toBe(true);
			expect(body.unifiedDiff).toContain("@@");
			expect(body.unifiedDiff).toContain("FIRST_HUNK_000");
			expect(body.unifiedDiff).not.toContain("SECOND_HUNK_249");
			expect(Buffer.byteLength(body.unifiedDiff, "utf8")).toBeLessThanOrEqual(64 * 1024);
		});
	});

	test("returns diff_unavailable reasons for no git root and released worktrees", async () => {
		await withDiffDaemon({}, async ({ daemon, projectId, home }) => {
			const standalone = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ cwd: home }),
			});
			expect(standalone.status).toBe(201);
			const standaloneId = ((await standalone.json()) as { session: { id: string } }).session.id;
			const noGit = await api(daemon, `/api/sessions/${standaloneId}/diff`);
			expect(noGit.status).toBe(409);
			expect(await noGit.json()).toMatchObject({
				error: "diff_unavailable",
				reason: "no_git_root",
			});

			const isolatedResponse = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId, worktree: "isolated" }),
			});
			expect(isolatedResponse.status).toBe(201);
			const isolated = ((await isolatedResponse.json()) as { session: { id: string } }).session;
			await api(daemon, `/api/sessions/${isolated.id}/close`, {
				method: "POST",
				body: "{}",
			});
			await waitFor(async () => {
				const list = await api(daemon, "/api/sessions");
				const body = (await list.json()) as {
					sessions: Array<{ id: string; worktree: { state: string } | null }>;
				};
				return body.sessions.find((item) => item.id === isolated.id)?.worktree?.state === "released";
			});
			const released = await api(daemon, `/api/sessions/${isolated.id}/diff`);
			expect(released.status).toBe(409);
			expect(await released.json()).toMatchObject({
				error: "diff_unavailable",
				reason: "worktree_released",
			});
		});
	});

	test("refuses a standalone cwd diff when the root is the denied home repository", async () => {
		await withDiffDaemon({}, async ({ daemon, home }) => {
			runGit(["init", "-q", "-b", "main"], home);
			writeFileSync(join(home, "dot.txt"), "secret\n");
			runGit(["add", "dot.txt"], home);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "home"],
				home,
			);
			const standalone = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ cwd: home }),
			});
			expect(standalone.status).toBe(201);
			const standaloneId = ((await standalone.json()) as { session: { id: string } }).session.id;
			const response = await api(daemon, `/api/sessions/${standaloneId}/diff`);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: "diff_unavailable",
				reason: "no_git_root",
			});
		});
	});

	test("slow git is killed with 503 diff_timeout while health still answers promptly", async () => {
		await withDiffDaemon({ wrapperGit: true }, async ({ daemon, projectId }) => {
			const created = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId }),
			});
			const session = ((await created.json()) as { session: { id: string } }).session;
			const diffPromise = api(daemon, `/api/sessions/${session.id}/diff`);
			const healthStarted = Date.now();
			const health = await api(daemon, "/api/health");
			expect(health.status).toBe(200);
			expect(Date.now() - healthStarted).toBeLessThan(100);
			const diff = await diffPromise;
			expect(diff.status).toBe(503);
			expect(((await diff.json()) as { error: string }).error).toBe("diff_timeout");
		});
	}, 15000);

	test("caps a 300 KiB diff at 256 KiB and 300 file listings", async () => {
		await withDiffDaemon({}, async ({ daemon, projectId, repo }) => {
			// One tracked file with many changes beyond the global cap.
			const lines: string[] = [];
			for (let index = 0; index < 12000; index += 1) {
				lines.push(`changed line ${index} of the large diff`);
			}
			writeFileSync(join(repo, "a.txt"), `${lines.join("\n")}\n`);
			for (let index = 0; index < 305; index += 1) {
				writeFileSync(join(repo, `many-${String(index).padStart(3, "0")}.txt`), "x\n");
			}
			const created = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId }),
			});
			const session = ((await created.json()) as { session: { id: string } }).session;
			const response = await api(daemon, `/api/sessions/${session.id}/diff`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				files: unknown[];
				unifiedDiff: string;
				truncated: boolean;
			};
			expect(body.files.length).toBeLessThanOrEqual(300);
			expect(Buffer.byteLength(body.unifiedDiff, "utf8")).toBeLessThanOrEqual(256 * 1024);
			expect(body.truncated).toBe(true);
			expect(body.unifiedDiff.startsWith("diff --git a/a.txt b/a.txt")).toBe(true);
			expect(body.unifiedDiff).toContain("changed line 0 of the large diff");
		});
	});
});

class CardExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	readonly sinks: TurnSink[] = [];
	generation(): string {
		return "s7:1";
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

describe("S7 diff_card on confirmed turn", () => {
	test("appends one redacted diff_card limited to written files", async () => {
		const profileDir = join(testRoot(), `s7-card-${Math.random().toString(16).slice(2)}`);
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s7" });
		const executor = new CardExecutor();
		const authority = createAuthority({ store });
		const projectRepository = createProjectRepository();
		const projectService = createRegisterProject({ store, authority });
		const repo = makeRepo("s7-card-repo");
		const project = projectService.register({ name: `s7-card-${Date.now()}`, rootPath: repo });
		const service = createPiSessionService({
			store,
			authority,
			projectRepository,
			executor,
			redaction: createRedactor(),
			profileDir,
		});
		try {
			const session = service.createSession({ projectId: project.id, modelRef: "faux/faux-1" });
			const sent = await service.sendMessage(session.id, {
				requestId: `req-s7-card-${Date.now()}`,
				content: "write notes",
			});
			expect(sent.status).toBe(202);
			await waitFor(() => executor.sinks.length > 0);
			service.updateSession(session.id, { permissionMode: "auto" });
			const gate = await service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-s7-write",
				toolName: "write",
				arguments: { path: "notes.txt", content: "password=hunter2\nline two\n" },
			});
			expect(gate.kind).toBe("allow");
			const executed = await service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-s7-write",
				toolName: "write",
				arguments: { path: "notes.txt", content: "password=hunter2\nline two\n" },
				expectedRevision: "absent",
			});
			expect(executed.isError).not.toBe(true);
			executor.sinks[0]?.settled(sent.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-1",
					parts: [
						{
							role: "assistant",
							kind: "message",
							payload: { text: "done" },
						},
					],
				},
			});
			await waitFor(
				() =>
					(
						store.sqlite
							.query("SELECT COUNT(*) AS count FROM session_entry WHERE kind = 'diff_card';")
							.get() as { count: number }
					).count === 1,
			);
			const row = store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE kind = 'diff_card' LIMIT 1;")
				.get() as { payload_json: string };
			const payload = JSON.parse(row.payload_json) as {
				title: string;
				diff: string;
				truncated?: boolean;
			};
			expect(payload.title).toBe("1 arquivos alterados");
			expect(payload.diff).toContain("+line two");
			expect(payload.diff).toContain("password=***");
			expect(payload.diff).not.toContain("hunter2");
			expect(payload.truncated).toBe(false);
		} finally {
			store.sqlite.close();
		}
	});

	test("omits a renamed sensitive file from diff_card written paths", async () => {
		const profileDir = join(testRoot(), `s7-card-rename-${Math.random().toString(16).slice(2)}`);
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s7" });
		const executor = new CardExecutor();
		const authority = createAuthority({ store });
		const projectRepository = createProjectRepository();
		const projectService = createRegisterProject({ store, authority });
		const repo = makeRepo("s7-card-rename-repo");
		const project = projectService.register({ name: `s7-card-rename-${Date.now()}`, rootPath: repo });
		runGit(["mv", ".env", "notes.txt"], repo);
		writeFileSync(
			join(repo, "notes.txt"),
			"TRACKED_SECRET=base\nC=3\nD=4\nE=5\nEXTRA=1\n",
		);
		const service = createPiSessionService({
			store,
			authority,
			projectRepository,
			executor,
			redaction: createRedactor(),
			profileDir,
		});
		try {
			const session = service.createSession({ projectId: project.id, modelRef: "faux/faux-1" });
			const sent = await service.sendMessage(session.id, {
				requestId: `req-s7-card-rename-${Date.now()}`,
				content: "edit notes",
			});
			expect(sent.status).toBe(202);
			await waitFor(() => executor.sinks.length > 0);
			service.updateSession(session.id, { permissionMode: "auto" });
			const gate = await service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-rename",
				callId: "call-s7-rename",
				toolName: "edit",
				arguments: { path: "notes.txt", oldText: "C=3", newText: "C=4" },
			});
			expect(gate.kind).toBe("allow");
			const executed = await service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-rename",
				callId: "call-s7-rename",
				toolName: "edit",
				arguments: { path: "notes.txt", oldText: "C=3", newText: "C=4" },
			});
			expect(executed.isError).not.toBe(true);
			executor.sinks[0]?.settled(sent.receipt.turnId, {
				kind: "confirmed",
				finalEntry: {
					executorEntryId: "exec-1",
					parts: [
						{
							role: "assistant",
							kind: "message",
							payload: { text: "done" },
						},
					],
				},
			});
			await waitFor(
				() =>
					(
						store.sqlite
							.query("SELECT COUNT(*) AS count FROM session_entry WHERE kind = 'diff_card';")
							.get() as { count: number }
					).count === 1,
			);
			const row = store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE kind = 'diff_card' LIMIT 1;")
				.get() as { payload_json: string };
			const payload = JSON.parse(row.payload_json) as {
				title: string;
				diff: string;
				truncated?: boolean;
			};
			expect(payload.title).toBe("1 arquivos alterados");
			expect(payload.diff).not.toContain("TRACKED_SECRET");
			expect(payload.diff).not.toContain("EXTRA=1");
			expect(payload.diff).not.toContain("notes.txt");
		} finally {
			store.sqlite.close();
		}
	});
});
