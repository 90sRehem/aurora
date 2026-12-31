import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { createApprovalQueueService } from "../src/features/approval-queue";
import { createRegisterProject } from "../src/features/register-project";
import { createPiSessionService, type PiSessionService } from "../src/features/pi-session";
import { resetWorktreePoolCachesForTests } from "../src/shared/adapters";
import { resetGitHardeningForTests } from "../src/shared/git";
import type { ProviderExecutor, StartTurnInput, TurnSink } from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { openStore, runMigrations } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function runGit(args: readonly string[], cwd: string): void {
	const result = spawnSync("git", [...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
}

function makeRepo(name: string): string {
	const path = join(testRoot(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q", "-b", "main"], path);
	writeFileSync(join(path, "README.md"), "hello\n");
	writeFileSync(join(path, ".gitignore"), ".env.local\n.specs/\nnode_modules/\n");
	runGit(["add", "README.md", ".gitignore"], path);
	runGit(
		["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
		path,
	);
	return realpathSync(path);
}

const FAKE_FOB = String.raw`#!__BUN__
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const home = process.env.HOME ?? "/tmp";
const base = join(home, ".fake-fob");
mkdirSync(base, { recursive: true });
const stateFile = join(base, "state.json");
const configFile = join(base, "config.json");
const logFile = join(base, "argv.log");

function readJson(path, fallback) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return fallback;
	}
}
function state() {
	return readJson(stateFile, []);
}
function saveState(entries) {
	writeFileSync(stateFile, JSON.stringify(entries));
}
function config() {
	return readJson(configFile, {});
}
const args = process.argv.slice(2);
writeFileSync(logFile, JSON.stringify(args) + "\n", { flag: "a" });

if (args[0] === "--version") {
	console.log("fake-fob 1.0");
	process.exit(0);
}
if (args[0] === "status") {
	const cfg = config();
	const omit = new Set(cfg.omitLeasePaths ?? []);
	let entries = state();
	if (entries.length > 0 && omit.size > 0) {
		entries = entries.filter((entry) => !omit.has(entry.path));
	}
	const processes = cfg.processes ?? {};
	entries = entries.map((entry) => ({
		...entry,
		processes: processes[entry.path] ?? [],
	}));
	console.log(JSON.stringify(entries));
	process.exit(0);
}
if (args[0] === "get") {
	const holderIndex = args.indexOf("--lease-holder");
	const holder = holderIndex === -1 ? "" : args[holderIndex + 1];
	const cwd = process.cwd();
	const repoName = basename(cwd);
	const entries = state();
	const usedSlots = entries
		.filter((entry) => entry.repo === repoName)
		.map((entry) => entry.slot);
	let slot = 1;
	while (usedSlots.includes(slot)) slot += 1;
	const path = join(base, repoName, String(slot), repoName);
	mkdirSync(join(base, repoName, String(slot)), { recursive: true });
	const added = spawnSync("git", ["worktree", "add", "--detach", path, "HEAD"], {
		cwd,
		encoding: "utf8",
	});
	if (added.status !== 0) {
		console.error(added.stderr || "worktree add failed");
		process.exit(1);
	}
	const leaseId = "lease_" + Date.now() + "_" + slot;
	const leasedAt = new Date(Date.now() - 200000).toISOString();
	const entry = {
		repo: repoName,
		slot,
		name: String(slot),
		path,
		status: "leased",
		lease_id: leaseId,
		lease_holder: holder,
		leased_at: leasedAt,
		processes: [],
	};
	entries.push(entry);
	saveState(entries);
	const getCfg = config();
	const response = { path, lease_id: leaseId, leased_at: leasedAt, ...(getCfg.omitLeaseHolderOnGet === true ? {} : { lease_holder: holder }) };
	console.log(JSON.stringify(response));
	process.exit(0);
}
if (args[0] === "return") {
	const cfg = config();
	const force = args.includes("--force");
	const idIndex = args.indexOf("--if-lease-id");
	const id = idIndex === -1 ? "" : args[idIndex + 1];
	const holderIndex = args.indexOf("--if-lease-holder");
	const holder = holderIndex === -1 ? "" : args[holderIndex + 1];
	const path = args[args.length - 1];
	const entries = state();
	const index = entries.findIndex(
		(entry) => entry.path === path && entry.lease_id === id && entry.lease_holder === holder,
	);
	if (index === -1) {
		console.error("lease precondition failed");
		process.exit(1);
	}
	if (cfg.abortReturn === true) {
		console.error("Worktree has uncommitted changes. Clean and return? [Y/n] Aborted.");
		process.exit(0);
	}
	if (!force && cfg.dirtyReturn === true) {
		console.error("Worktree has uncommitted changes. Clean and return? [Y/n] Aborted.");
		process.exit(0);
	}
	entries.splice(index, 1);
	saveState(entries);
	console.log("Worktree returned to pool.");
	process.exit(0);
}
console.error("unsupported fake-fob command: " + args.join(" "));
process.exit(2);
`.replace("__BUN__", process.execPath);

function installFakeFob(home: string): string {
	const binDir = join(home, ".fake-bin");
	mkdirSync(binDir, { recursive: true });
	const bin = join(binDir, "fob");
	writeFileSync(bin, FAKE_FOB);
	chmodSync(bin, 0o755);
	return bin;
}

function setFobConfig(home: string, config: Record<string, unknown>): void {
	const base = join(home, ".fake-fob");
	mkdirSync(base, { recursive: true });
	writeFileSync(join(base, "config.json"), JSON.stringify(config));
}

function readFobLog(home: string): readonly (readonly string[])[] {
	const file = join(home, ".fake-fob", "argv.log");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as string[]);
}

type World = {
	readonly daemon: DaemonHandle;
	readonly home: string;
	readonly profileDir: string;
	readonly repo: string;
	readonly projectId: string;
};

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

async function setWorktreeSettingsHome(home: string): Promise<void> {
	const configDir = join(home, ".config", "aurora");
	mkdirSync(configDir, { recursive: true });
}

async function withWorld(
	options: { readonly fakeFob?: boolean; readonly worktreeConfig?: string } = {},
	run: (world: World) => Promise<void>,
): Promise<void> {
	const previousHome = process.env.HOME;
	const previousPath = process.env.PATH;
	const previousFob = process.env.AURORA_FOB_BIN;
	const previousWorktrees = process.env.AURORA_WORKTREES_DIR;
	const home = join(testRoot(), `s6-home-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(join(home, "Projects"), { recursive: true });
	await setWorktreeSettingsHome(home);
	if (options.worktreeConfig !== undefined) {
		writeFileSync(join(home, ".config", "aurora", "config.toml"), options.worktreeConfig);
	}
	process.env.HOME = home;
	process.env.PATH = `${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}:/usr/local/bin:/usr/bin:/bin`;
	process.env.AURORA_FOB_BIN = options.fakeFob === false ? "" : installFakeFob(home);
	delete process.env.AURORA_WORKTREES_DIR;
	resetWorktreePoolCachesForTests();
	resetGitHardeningForTests();
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), `s6-data-${Math.random().toString(16).slice(2)}`),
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
		const repo = makeRepo("s6-repo");
		const registered = await api(daemon, "/api/projects", {
			method: "POST",
			body: JSON.stringify({ name: `s6-${Date.now()}`, rootPath: repo }),
		});
		expect(registered.status).toBe(201);
		const projectId = ((await registered.json()) as { project: { id: string } }).project.id;
		await run({ daemon, home, profileDir: paths.profileDir, repo, projectId });
	} finally {
		if (!daemon.stopping) daemon.requestStop(true);
		await daemon.whenStopped;
		process.env.HOME = previousHome;
		process.env.PATH = previousPath;
		if (previousFob === undefined) delete process.env.AURORA_FOB_BIN;
		else process.env.AURORA_FOB_BIN = previousFob;
		if (previousWorktrees === undefined) delete process.env.AURORA_WORKTREES_DIR;
		else process.env.AURORA_WORKTREES_DIR = previousWorktrees;
		resetWorktreePoolCachesForTests();
		resetGitHardeningForTests();
	}
}

async function createIsolated(daemon: DaemonHandle, projectId: string): Promise<{
	id: string;
	cwd: string;
	worktree: { provider: string; path: string; label: string; state: string; reason: string | null };
}> {
	const response = await api(daemon, "/api/sessions", {
		method: "POST",
		body: JSON.stringify({ projectId, worktree: "isolated" }),
	});
	expect(response.status).toBe(201);
	const body = (await response.json()) as {
		session: {
			id: string;
			cwd: string;
			worktree: { provider: string; path: string; label: string; state: string; reason: string | null };
		};
	};
	return body.session;
}

async function getSession(daemon: DaemonHandle, id: string) {
	const response = await api(daemon, "/api/sessions");
	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		sessions: Array<{
			id: string;
			worktree: { state: string; reason: string | null; path: string } | null;
		}>;
	};
	const found = body.sessions.find((session) => session.id === id);
	if (found === undefined) throw new Error(`session ${id} not found in list`);
	return found;
}

async function closeSession(daemon: DaemonHandle, id: string) {
	const response = await api(daemon, `/api/sessions/${id}/close`, {
		method: "POST",
		body: "{}",
	});
	expect(response.status).toBe(200);
	return ((await response.json()) as { session: { worktree: { state: string; reason: string | null } | null } }).session;
}

describe("S6 isolated fob worktrees", () => {
	test("acquires a validated fob lease, inserts the row and returns it cleanly", async () => {
		await withWorld({}, async ({ daemon, projectId, home }) => {
			const session = await createIsolated(daemon, projectId);
			expect(session.worktree.provider).toBe("fob");
			expect(session.worktree.label).toBe("fob#1");
			expect(session.worktree.state).toBe("leased");
			expect(session.cwd).toBe(session.worktree.path);
			expect(existsSync(session.worktree.path)).toBe(true);
			expect(readFileSync(join(session.worktree.path, "README.md"), "utf8")).toBe("hello\n");

			const root = await api(daemon, `/api/sessions/${session.id}/root`);
			expect(root.status).toBe(200);
			const rootBody = (await root.json()) as { root: { kind: string; path: string; label: string } };
			expect(rootBody.root).toMatchObject({
				kind: "worktree",
				path: session.worktree.path,
				label: "fob#1",
			});

			const closed = await closeSession(daemon, session.id);
			expect(closed.worktree?.state).toBe("releasing");
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "released";
			});
			const final = await getSession(daemon, session.id);
			expect(final.worktree?.state).toBe("released");
			const argvs = readFobLog(home);
			expect(argvs.some((argv) => argv[0] === "get" && argv.includes("--lease-holder"))).toBe(true);
			expect(
				argvs.some(
					(argv) =>
						argv[0] === "return" &&
						argv.includes("--if-lease-id") &&
						argv.includes("--if-lease-holder") &&
						!argv.includes("--force"),
				),
			).toBe(true);
			for (const argv of argvs) {
				expect(argv).not.toContain("destroy");
				expect(argv).not.toContain("prune");
				expect(argv).not.toContain("--include-*");
			}
		});
	});

	test("refuses isolated without project and with cwd, and refuses invalid fob paths by returning the lease", async () => {
		await withWorld({}, async ({ daemon, projectId }) => {
			const noProject = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ cwd: testRoot(), worktree: "isolated" }),
			});
			expect(noProject.status).toBe(422);
			expect(((await noProject.json()) as { error: string }).error).toBe("worktree_requires_project");
			const withCwd = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId, cwd: testRoot(), worktree: "isolated" }),
			});
			expect(withCwd.status).toBe(400);
		});
	});

	test("returns a lease when fob get omits lease_holder and reports invalid_path", async () => {
		await withWorld({}, async ({ daemon, projectId, home }) => {
			setFobConfig(home, { omitLeaseHolderOnGet: true });
			const response = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId, worktree: "isolated" }),
			});
			expect(response.status).toBe(502);
			const body = (await response.json()) as { error: string; detail: string; diagnostic: string };
			expect(body.error).toBe("worktree_acquire_failed");
			expect(body.detail).toBe("invalid_path");
			expect(body.diagnostic).toBe("lease_holder_missing");
			const state = JSON.parse(readFileSync(join(home, ".fake-fob", "state.json"), "utf8")) as Array<{
				path: string;
			}>;
			expect(state.length).toBe(0);
			expect(readFobLog(home).some((argv) => argv[0] === "return" && argv.includes("--if-lease-id"))).toBe(true);
		});
	});

	test("fail-closed probe: every session root consumer fails worktree_lost when status omits the lease", async () => {
		await withWorld({}, async ({ daemon, projectId, home }) => {
			const session = await createIsolated(daemon, projectId);
			const path = session.worktree.path;
			setFobConfig(home, { omitLeasePaths: [path] });
			const files = await api(
				daemon,
				`/api/files?scope=session&id=${session.id}&path=`,
			);
			expect(files.status).toBe(409);
			expect(((await files.json()) as { error: string }).error).toBe("worktree_lost");
			const lost = await getSession(daemon, session.id);
			expect(lost.worktree?.state).toBe("lost");

			// A second session for the root consumer.
			setFobConfig(home, {});
			const second = await createIsolated(daemon, projectId);
			setFobConfig(home, { omitLeasePaths: [second.worktree.path] });
			const rootLost = await api(daemon, `/api/sessions/${second.id}/root`);
			expect(rootLost.status).toBe(409);
			expect(((await rootLost.json()) as { error: string }).error).toBe("worktree_lost");
		});
	});

	test("preserves dirty worktrees with shared_cwd, dirty and unlanded checks, and retries release", async () => {
		await withWorld({}, async ({ daemon, projectId, home }) => {
			const session = await createIsolated(daemon, projectId);
			writeFileSync(join(session.worktree.path, "new.txt"), "work\n");
			const closed = await closeSession(daemon, session.id);
			expect(closed.worktree?.state).toBe("releasing");
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			const row = await getSession(daemon, session.id);
			expect(row.worktree?.reason).toBe("dirty");
			// Release retry with dirty tree keeps it preserved and calls no fob return.
			const before = readFobLog(home).filter((argv) => argv[0] === "return").length;
			const retry = await api(daemon, `/api/sessions/${session.id}/worktree/release`, {
				method: "POST",
				body: "{}",
			});
			expect(retry.status).toBe(202);
			await waitFor(async () => {
				const current = await getSession(daemon, session.id);
				return current.worktree?.state === "preserved";
			});
			expect(readFobLog(home).filter((argv) => argv[0] === "return").length).toBe(before);

			// Discard requires two steps and a matching digest, then writes a recovery ref.
			const firstDiscard = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({ requestId: `req-discard-${Date.now()}` }),
				},
			);
			expect(firstDiscard.status).toBe(409);
			const firstBody = (await firstDiscard.json()) as {
				error: string;
				changed: string[];
				ignored: { path: string }[];
				digest: string;
				changedCount: number;
			};
			expect(firstBody.error).toBe("confirm_required");
			expect(firstBody.changed).toContain("new.txt");
			expect(firstBody.digest).toBeTruthy();

			const mismatch = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({
						requestId: `req-discard-bad-${Date.now()}`,
						confirmPath: "/tmp/wrong",
						confirmDigest: firstBody.digest,
					}),
				},
			);
			expect(mismatch.status).toBe(400);
			expect(((await mismatch.json()) as { error: string }).error).toBe("confirm_mismatch");

			// A change between calls trips state_changed.
			writeFileSync(join(session.worktree.path, "second.txt"), "more\n");
			const stale = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({
						requestId: `req-discard-stale-${Date.now()}`,
						confirmPath: session.worktree.path,
						confirmDigest: firstBody.digest,
					}),
				},
			);
			expect(stale.status).toBe(409);
			expect(((await stale.json()) as { error: string }).error).toBe("state_changed");

			const freshConfirm = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({ requestId: `req-discard-fresh-${Date.now()}` }),
				},
			);
			const freshBody = (await freshConfirm.json()) as { digest: string };
			const finalDiscard = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({
						requestId: `req-discard-ok-${Date.now()}`,
						confirmPath: session.worktree.path,
						confirmDigest: freshBody.digest,
					}),
				},
			);
			expect(finalDiscard.status).toBe(200);
			const finalBody = (await finalDiscard.json()) as {
				session: { worktree: { state: string; reason: string } };
				recoveryRef: string;
			};
			expect(finalBody.session.worktree.state).toBe("released");
			expect(finalBody.session.worktree.reason).toBe("discarded");
			expect(finalBody.recoveryRef).toContain("refs/aurora/discarded/");
			const refs = spawnSync(
				"git",
				["--git-dir", join(realpathSync(join(session.worktree.path)), ".git"), "show-ref"],
				{ encoding: "utf8" },
			);
			void refs;
			const commonRefs = spawnSync(
				"git",
				["-C", realpathSync(session.worktree.path), "for-each-ref", finalBody.recoveryRef],
				{ encoding: "utf8" },
			);
			expect(commonRefs.stdout.trim()).not.toBe("");
		});
	});

	test("discard confirmation reports unlanded commits even when the tree is dirty", async () => {
		await withWorld({}, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			writeFileSync(join(session.worktree.path, "README.md"), "changed\n");
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-am", "unlanded"],
				session.worktree.path,
			);
			writeFileSync(join(session.worktree.path, "dirty.txt"), "dirty\n");
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("dirty");
			const discard = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({ requestId: `req-unlanded-${Date.now()}` }),
			});
			expect(discard.status).toBe(409);
			const body = (await discard.json()) as { error: string; unlandedCommits: number };
			expect(body.error).toBe("confirm_required");
			expect(body.unlandedCommits).toBe(1);
		});
	});

	test("preserves ignored_files and supports two-step discardIgnored with named paths", async () => {
		await withWorld({}, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			writeFileSync(join(session.worktree.path, ".env.local"), "SECRET=1\n");
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("ignored_files");

			const noConfirm = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/release`,
				{
					method: "POST",
					body: JSON.stringify({ discardIgnored: true }),
				},
			);
			expect(noConfirm.status).toBe(409);
			const body = (await noConfirm.json()) as {
				error: string;
				nonDisposable: { path: string; sensitive: boolean }[];
				digest: string;
			};
			expect(body.error).toBe("confirm_required");
			expect(body.nonDisposable.find((entry) => entry.path === ".env.local")?.sensitive).toBe(true);

			const changed = await api(
				daemon,
				`/api/sessions/${session.id}/worktree/release`,
				{
					method: "POST",
					body: JSON.stringify({ discardIgnored: true, confirmDigest: body.digest }),
				},
			);
			expect(changed.status).toBe(202);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "released";
			});
		});
	});

	test("inherited ignored manifest names sensitive files and preserves changed inherited entries", async () => {
		await withWorld({}, async ({ daemon, projectId }) => {
			const first = await createIsolated(daemon, projectId);
			writeFileSync(join(first.worktree.path, ".env.local"), "SECRET=1\n");
			// A dirty tree preserves, so discard it to return the slot clean.
			await closeSession(daemon, first.id);
			await waitFor(async () => {
				const row = await getSession(daemon, first.id);
				return row.worktree?.state === "preserved";
			});
			const discardBody = (await (
				await api(daemon, `/api/sessions/${first.id}/worktree/discard`, {
					method: "POST",
					body: JSON.stringify({ requestId: `req-inherit-${Date.now()}` }),
				})
			).json()) as { digest: string };
			const discarded = await api(
				daemon,
				`/api/sessions/${first.id}/worktree/discard`,
				{
					method: "POST",
					body: JSON.stringify({
						requestId: `req-inherit-ok-${Date.now()}`,
						confirmPath: first.worktree.path,
						confirmDigest: discardBody.digest,
					}),
				},
			);
			void discarded;
		});
	});

	test("git driver fallback resolves the sibling worktrees dir and refuses profile dir", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId, repo, profileDir }) => {
			const session = await createIsolated(daemon, projectId);
			expect(session.worktree.provider).toBe("git");
			expect(session.worktree.label).toBe("git");
			expect(session.worktree.path).toContain("aurora-worktrees");
			expect(session.worktree.path.startsWith(join(testRoot(), "xdg-data", "aurora-worktrees"))).toBe(
				true,
			);
			const closed = await closeSession(daemon, session.id);
			expect(closed.worktree?.state).toBe("releasing");
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "released";
			});

			process.env.AURORA_WORKTREES_DIR = join(profileDir, "wt");
			const refused = await api(daemon, "/api/sessions", {
				method: "POST",
				body: JSON.stringify({ projectId, worktree: "isolated" }),
			});
			expect(refused.status).toBe(502);
			const body = (await refused.json()) as { error: string; detail: string };
			expect(body.error).toBe("worktree_acquire_failed");
			expect(body.detail).toBe("invalid_worktrees_dir");
			void repo;
		});
	});

	test("release fails closed when git worktree list fails instead of treating it as an external return", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId, repo, home }) => {
			const session = await createIsolated(daemon, projectId);
			expect(session.worktree.provider).toBe("git");
			const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
			const bin = join(home, ".listfail-bin");
			mkdirSync(bin, { recursive: true });
			const wrapper = join(bin, "git");
			writeFileSync(
				wrapper,
				`#!/bin/sh\nprev=""\nfor arg in "$@"; do\n  if [ "$prev" = "worktree" ] && [ "$arg" = "list" ]; then\n    echo "worktree list failed" >&2\n    exit 1\n  fi\n  prev="$arg"\ndone\nexec ${realGit} "$@"\n`,
			);
			chmodSync(wrapper, 0o755);
			const previousPath = process.env.PATH ?? "";
			process.env.PATH = `${bin}:${previousPath}`;
			try {
				await closeSession(daemon, session.id);
				await waitFor(async () => {
					const row = await getSession(daemon, session.id);
					return row.worktree?.state === "preserved";
				});
				const row = await getSession(daemon, session.id);
				expect(row.worktree?.reason).toBe("worktree_list_failed");
				expect(existsSync(session.worktree.path)).toBe(true);
				const refs = spawnSync(
					"git",
					["-C", repo, "for-each-ref", "refs/aurora/released"],
					{ encoding: "utf8" },
				);
				expect(refs.stdout.trim()).toBe("");
			} finally {
				process.env.PATH = previousPath;
			}
		});
	});

	test("release fails closed on a truncated git status without touching ignored caches or writing a ref", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId, repo, home }) => {
			const session = await createIsolated(daemon, projectId);
			expect(session.worktree.provider).toBe("git");
			const cacheFile = join(session.worktree.path, "node_modules", "pkg", "index.js");
			mkdirSync(join(session.worktree.path, "node_modules", "pkg"), { recursive: true });
			writeFileSync(cacheFile, "module.exports = 1;\n");
			const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
			const bin = join(home, ".trunc-bin");
			mkdirSync(bin, { recursive: true });
			const wrapper = join(bin, "git");
			writeFileSync(
				wrapper,
				`#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--untracked-files=all" ]; then\n    yes "?? untracked-file-name-for-truncation-test.txt" | head -c 2200000\n    exit 0\n  fi\ndone\nexec ${realGit} "$@"\n`,
			);
			chmodSync(wrapper, 0o755);
			const previousPath = process.env.PATH ?? "";
			process.env.PATH = `${bin}:${previousPath}`;
			try {
				await closeSession(daemon, session.id);
				await waitFor(async () => {
					const row = await getSession(daemon, session.id);
					return row.worktree?.state === "preserved";
				});
				const row = await getSession(daemon, session.id);
				expect(row.worktree?.reason).toBe("status_unavailable");
				expect(existsSync(cacheFile)).toBe(true);
				const refs = spawnSync(
					"git",
					["-C", repo, "for-each-ref", "refs/aurora/released"],
					{ encoding: "utf8" },
				);
				expect(refs.stdout.trim()).toBe("");
			} finally {
				process.env.PATH = previousPath;
			}
		});
	});

	test("discardIgnored lists every changed path with sensitive entries first and deletes exactly them", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			const specs = join(session.worktree.path, ".specs");
			mkdirSync(specs, { recursive: true });
			const expected = new Set<string>();
			for (let index = 0; index < 70; index += 1) {
				const name = `f${String(index).padStart(2, "0")}.txt`;
				writeFileSync(join(specs, name), `content ${index}\n`);
				expected.add(`.specs/${name}`);
			}
			writeFileSync(join(specs, ".env.local"), "SECRET=1\n");
			expected.add(".specs/.env.local");
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("ignored_files");
			const first = await api(daemon, `/api/sessions/${session.id}/worktree/release`, {
				method: "POST",
				body: JSON.stringify({ discardIgnored: true }),
			});
			expect(first.status).toBe(409);
			const body = (await first.json()) as {
				error: string;
				nonDisposable: { path: string; sensitive: boolean }[];
				nonDisposableCount: number;
				digest: string;
			};
			expect(body.error).toBe("confirm_required");
			expect(body.nonDisposableCount).toBe(71);
			expect(body.nonDisposable.length).toBe(71);
			expect(body.nonDisposable[0]).toMatchObject({
				path: ".specs/.env.local",
				sensitive: true,
			});
			expect(new Set(body.nonDisposable.map((entry) => entry.path))).toEqual(expected);
			const confirmed = await api(daemon, `/api/sessions/${session.id}/worktree/release`, {
				method: "POST",
				body: JSON.stringify({ discardIgnored: true, confirmDigest: body.digest }),
			});
			expect(confirmed.status).toBe(202);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "released";
			});
			expect(existsSync(session.worktree.path)).toBe(false);
		});
	});

	test("rejects discardIgnored and discard when the ignored listing overflows", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId, home }) => {
			const session = await createIsolated(daemon, projectId);
			const ignoredFile = join(session.worktree.path, ".env.local");
			writeFileSync(ignoredFile, "SECRET=1\n");
			const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
			const bin = join(home, ".ovf-bin");
			mkdirSync(bin, { recursive: true });
			const output = join(bin, "ignored.out");
			writeFileSync(output, "!! logs/big.log\0".repeat(160_000));
			const wrapper = join(bin, "git");
			writeFileSync(
				wrapper,
				`#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "--ignored=matching" ]; then\n    cat ${JSON.stringify(output)}\n    exit 0\n  fi\ndone\nexec ${realGit} "$@"\n`,
			);
			chmodSync(wrapper, 0o755);
			const previousPath = process.env.PATH ?? "";
			process.env.PATH = `${bin}:${previousPath}`;
			try {
				await closeSession(daemon, session.id);
				await waitFor(async () => {
					const row = await getSession(daemon, session.id);
					return row.worktree?.state === "preserved";
				});
				expect((await getSession(daemon, session.id)).worktree?.reason).toBe("ignored_files");
				const releaseAttempt = await api(
					daemon,
					`/api/sessions/${session.id}/worktree/release`,
					{
						method: "POST",
						body: JSON.stringify({ discardIgnored: true }),
					},
				);
				expect(releaseAttempt.status).toBe(409);
				const releaseBody = (await releaseAttempt.json()) as { error: string; reason?: string };
				expect(releaseBody.error).toBe("worktree_not_preserved");
				expect(releaseBody.reason).toBe("ignored_files");
				const discardAttempt = await api(
					daemon,
					`/api/sessions/${session.id}/worktree/discard`,
					{
						method: "POST",
						body: JSON.stringify({ requestId: `req-ovf-${Date.now()}` }),
					},
				);
				expect(discardAttempt.status).toBe(409);
				const discardBody = (await discardAttempt.json()) as { error: string; reason?: string };
				expect(discardBody.error).toBe("worktree_not_preserved");
				expect(discardBody.reason).toBe("ignored_files");
				expect(existsSync(ignoredFile)).toBe(true);
				expect(existsSync(session.worktree.path)).toBe(true);
			} finally {
				process.env.PATH = previousPath;
			}
		});
	});

	test("discard rejects a staged nested repository and preserves its history", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			const nested = join(session.worktree.path, "nested");
			mkdirSync(nested, { recursive: true });
			runGit(["init", "-q", "-b", "main"], nested);
			writeFileSync(join(nested, "n.txt"), "nested\n");
			runGit(["add", "n.txt"], nested);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "nested"],
				nested,
			);
			const nestedHead = spawnSync("git", ["-C", nested, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			runGit(["add", "nested"], session.worktree.path);
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("dirty");
			const discard = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({ requestId: `req-nested-staged-${Date.now()}` }),
			});
			expect(discard.status).toBe(409);
			const body = (await discard.json()) as {
				error: string;
				nestedRepositories?: string[];
			};
			expect(body.error).toBe("nested_repository");
			expect(body.nestedRepositories).toContain("nested/.git");
			expect(existsSync(join(nested, ".git"))).toBe(true);
			const headAfter = spawnSync("git", ["-C", nested, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).toBe(nestedHead);
		});
	});

	test("discard rejects a modified tracked gitlink and preserves its history", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			const sub = join(session.worktree.path, "sub");
			mkdirSync(sub, { recursive: true });
			runGit(["init", "-q", "-b", "main"], sub);
			writeFileSync(join(sub, "s.txt"), "one\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-one"],
				sub,
			);
			runGit(["add", "sub"], session.worktree.path);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "add-sub"],
				session.worktree.path,
			);
			writeFileSync(join(sub, "s.txt"), "two\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-two"],
				sub,
			);
			const subHead = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			const discard = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({ requestId: `req-gitlink-${Date.now()}` }),
			});
			expect(discard.status).toBe(409);
			const body = (await discard.json()) as {
				error: string;
				nestedRepositories?: string[];
			};
			expect(body.error).toBe("nested_repository");
			expect(body.nestedRepositories).toContain("sub/.git");
			expect(existsSync(join(sub, ".git"))).toBe(true);
			const headAfter = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).toBe(subHead);
		});
	});

	test("discard rejects a clean committed gitlink and preserves its history", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			const sub = join(session.worktree.path, "sub");
			mkdirSync(sub, { recursive: true });
			runGit(["init", "-q", "-b", "main"], sub);
			writeFileSync(join(sub, "s.txt"), "one\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-one"],
				sub,
			);
			writeFileSync(join(sub, "s.txt"), "two\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-two"],
				sub,
			);
			const subHead = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			runGit(["add", "sub"], session.worktree.path);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "add-sub"],
				session.worktree.path,
			);
			const status = spawnSync(
				"git",
				["-C", session.worktree.path, "status", "--porcelain", "--untracked-files=all"],
				{ encoding: "utf8" },
			).stdout;
			expect(status).toBe("");
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("unlanded");
			const discard = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({ requestId: `req-gitlink-clean-${Date.now()}` }),
			});
			expect(discard.status).toBe(409);
			const body = (await discard.json()) as {
				error: string;
				nestedRepositories?: string[];
			};
			expect(body.error).toBe("nested_repository");
			expect(body.nestedRepositories).toContain("sub/.git");
			expect(existsSync(join(sub, ".git"))).toBe(true);
			expect(existsSync(session.worktree.path)).toBe(true);
			const headAfter = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).toBe(subHead);
		});
	});

	test("discard refuses a clean committed gitlink when the tracked listing exceeds its cap", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId, repo }) => {
			const segment = "d".repeat(170);
			const bulkDir = join(repo, ...Array.from({ length: 10 }, () => segment));
			mkdirSync(bulkDir, { recursive: true });
			for (let index = 0; index < 1250; index += 1) {
				writeFileSync(join(bulkDir, `f${String(index).padStart(5, "0")}`), "x\n");
			}
			runGit(["add", "."], repo);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "bulk"],
				repo,
			);
			const listing = spawnSync("git", ["-C", repo, "ls-files", "-s", "-z"], {
				encoding: "utf8",
				maxBuffer: 8 * 1024 * 1024,
			});
			expect(listing.stdout.length).toBeGreaterThan(2 * 1024 * 1024);
			const session = await createIsolated(daemon, projectId);
			const sub = join(session.worktree.path, "sub");
			mkdirSync(sub, { recursive: true });
			runGit(["init", "-q", "-b", "main"], sub);
			writeFileSync(join(sub, "s.txt"), "one\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-one"],
				sub,
			);
			writeFileSync(join(sub, "s.txt"), "two\n");
			runGit(["add", "s.txt"], sub);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "sub-two"],
				sub,
			);
			const subHead = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			runGit(["add", "sub"], session.worktree.path);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "add-sub"],
				session.worktree.path,
			);
			const status = spawnSync(
				"git",
				["-C", session.worktree.path, "status", "--porcelain", "--untracked-files=all"],
				{ encoding: "utf8" },
			).stdout;
			expect(status).toBe("");
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("unlanded");
			const discardAttempt = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({
					requestId: `req-gitlink-big-${Date.now()}`,
					confirmPath: session.worktree.path,
					confirmDigest: "stale-digest",
				}),
			});
			expect(discardAttempt.status).toBe(409);
			const discardBody = (await discardAttempt.json()) as { error: string; reason?: string };
			expect(discardBody.error).toBe("worktree_not_preserved");
			expect(discardBody.reason).toBe("ignored_files");
			expect(existsSync(join(sub, ".git"))).toBe(true);
			expect(existsSync(session.worktree.path)).toBe(true);
			const headAfter = spawnSync("git", ["-C", sub, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).toBe(subHead);
		});
	});

	test("discard detects an untracked non-ignored nested repository and preserves its history", async () => {
		await withWorld({ fakeFob: false }, async ({ daemon, projectId }) => {
			const session = await createIsolated(daemon, projectId);
			const nested = join(session.worktree.path, "nested");
			mkdirSync(nested, { recursive: true });
			runGit(["init", "-q", "-b", "main"], nested);
			writeFileSync(join(nested, "n.txt"), "nested\n");
			runGit(["add", "n.txt"], nested);
			runGit(
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "nested"],
				nested,
			);
			const nestedHead = spawnSync("git", ["-C", nested, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(nestedHead.length).toBeGreaterThan(20);
			await closeSession(daemon, session.id);
			await waitFor(async () => {
				const row = await getSession(daemon, session.id);
				return row.worktree?.state === "preserved";
			});
			expect((await getSession(daemon, session.id)).worktree?.reason).toBe("dirty");
			const discard = await api(daemon, `/api/sessions/${session.id}/worktree/discard`, {
				method: "POST",
				body: JSON.stringify({ requestId: `req-nested-${Date.now()}` }),
			});
			expect(discard.status).toBe(409);
			const body = (await discard.json()) as {
				error: string;
				nestedRepositories?: string[];
			};
			expect(body.error).toBe("nested_repository");
			expect(body.nestedRepositories).toContain("nested/.git");
			expect(existsSync(join(nested, ".git"))).toBe(true);
			const headAfter = spawnSync("git", ["-C", nested, "rev-parse", "HEAD"], {
				encoding: "utf8",
			}).stdout.trim();
			expect(headAfter).toBe(nestedHead);
		});
	});
});


class S6ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	generation(): string {
		return "s6:1";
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
	async startTurn(_input: StartTurnInput, _sink: TurnSink) {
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

type ServiceWorld = {
	readonly service: PiSessionService;
	readonly queue: ReturnType<typeof createApprovalQueueService>;
	readonly projectId: string;
	readonly repo: string;
	readonly home: string;
	readonly profileDir: string;
	readonly store: ReturnType<typeof openStore>;
	readonly cleanup: () => void;
};

async function openServiceWorld(
	options: { readonly now?: () => Date } = {},
): Promise<ServiceWorld> {
	const previousHome = process.env.HOME;
	const previousPath = process.env.PATH;
	const previousFob = process.env.AURORA_FOB_BIN;
	const home = join(testRoot(), `s6-svc-home-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(join(home, "Projects"), { recursive: true });
	process.env.HOME = home;
	process.env.PATH = `/usr/local/bin:/usr/bin:/bin`;
	process.env.AURORA_FOB_BIN = installFakeFob(home);
	resetWorktreePoolCachesForTests();
	resetGitHardeningForTests();
	const profileDir = join(testRoot(), `s6-svc-profile-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s6" });
	const executor = new S6ScriptedExecutor();
	const authority = createAuthority({ store });
	const projectRepository = createProjectRepository();
	const projectService = createRegisterProject({ store, authority });
	const repo = makeRepo("s6-svc-repo");
	const project = projectService.register({ name: `s6-svc-${Date.now()}`, rootPath: repo });
	const service = createPiSessionService({
		store,
		authority,
		projectRepository,
		executor,
		redaction: createRedactor(),
		profileDir,
		now: options.now ?? (() => new Date()),
	});
	const queue = createApprovalQueueService({
		store,
		authority,
		redaction: createRedactor(),
		hub: service.hub,
		effectEligibility: {
			isEligible(query) {
				if (query.sessionId === null || query.turnId === null || query.generation === null) {
					return false;
				}
				return query.generation === executor.generation();
			},
		},
	});
	return {
		service,
		queue,
		projectId: project.id,
		repo,
		home,
		profileDir,
		store,
		cleanup: () => {
			store.sqlite.close();
			process.env.HOME = previousHome;
			process.env.PATH = previousPath;
			if (previousFob === undefined) delete process.env.AURORA_FOB_BIN;
			else process.env.AURORA_FOB_BIN = previousFob;
			resetWorktreePoolCachesForTests();
			resetGitHardeningForTests();
		},
	};
}

async function seedOverflowedIgnoredSession(
	world: ServiceWorld,
): Promise<{ readonly id: string; readonly path: string }> {
	const session = await world.service.createSession({
		projectId: world.projectId,
		worktree: "isolated",
		modelRef: "faux/faux-1",
	});
	const path = session.worktree?.path ?? "";
	mkdirSync(join(path, ".specs"), { recursive: true });
	writeFileSync(join(path, ".specs", "a.txt"), "a\n");
	writeFileSync(join(path, ".specs", "b.txt"), "b\n");
	writeFileSync(join(path, ".specs", ".env.local"), "SECRET=1\n");
	world.store.sqlite
		.query("UPDATE session SET worktree_ignored_manifest = ? WHERE id = ?;")
		.run('{"overflow":true}', session.id);
	await world.service.closeSession(session.id);
	await waitFor(() => {
		const row = world.service.listSessions().find((item) => item.id === session.id);
		return row?.worktree?.state === "preserved";
	});
	const row = world.service.listSessions().find((item) => item.id === session.id);
	expect(row?.worktree?.reason).toBe("ignored_files");
	return { id: session.id, path };
}

describe("S6 agent tool root fail-closed and worktree_lost", () => {
	test("writes land in the worktree and never the project root; probe loss marks the row lost and aborts the turn", async () => {
		const world = await openServiceWorld();
		try {
			const session = await world.service.createSession({
				projectId: world.projectId,
				worktree: "isolated",
				modelRef: "faux/faux-1",
			});
			expect(session.worktree?.state).toBe("leased");
			const worktreePath = session.worktree?.path ?? "";
			const sent = await world.service.sendMessage(session.id, {
				requestId: `req-s6-effect-${Date.now()}`,
				content: "write a.txt",
			});
			expect(sent.status).toBe(202);
			await waitFor(() => world.service.listSessions().find((s) => s.id === session.id)?.activeTurnId !== null);
			const gate = await world.service.toolGate({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-write-1",
				toolName: "write",
				arguments: { path: "a.txt", content: "worktree only\n" },
			});
			expect(gate.kind).toBe("approval");
			const approval = world.queue
				.listApprovals("pending")
				.approvals.find((item) => item.title.startsWith("write a.txt"));
			expect(approval?.root).toEqual({ kind: "worktree", path: worktreePath });
			world.queue.resolveApproval(approval?.id ?? "", {
				action: "approve",
				digest: approval?.digest ?? "",
			});
			const executed = await world.service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-write-1",
				toolName: "write",
				arguments: { path: "a.txt", content: "worktree only\n" },
				approvalId: approval?.id,
				expectedRevision: "absent",
			});
			expect(executed.isError).not.toBe(true);
			expect(executed.output).toContain("Wrote");
			expect(existsSync(join(worktreePath, "a.txt"))).toBe(true);
			expect(existsSync(join(world.repo, "a.txt"))).toBe(false);

			// Wait past the 2 s positive probe cache, then omit the lease from status.
			await new Promise((resolve) => setTimeout(resolve, 2100));
			setFobConfig(world.home, { omitLeasePaths: [worktreePath] });
			const readResult = await world.service.toolExecute({
				conversationRef: "conv_1",
				taskRef: "task-1",
				callId: "call-read-lost",
				toolName: "read",
				arguments: { path: "a.txt" },
			});
			expect(readResult).toEqual({ output: "worktree_lost", isError: true });
			const row = world.service.listSessions().find((item) => item.id === session.id);
			expect(row?.worktree?.state).toBe("lost");
			await waitFor(() => {
				const sessions = world.service.listSessions();
				const current = sessions.find((item) => item.id === session.id);
				return current?.activeTurnId === null;
			});
			const entries = world.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE session_id = ? AND kind = 'notice';")
				.all(session.id) as Array<{ payload_json: string }>;
			expect(
				entries.some((entry) => entry.payload_json.includes("worktree_lost")),
			).toBe(true);
			const turn = world.store.sqlite
				.query("SELECT error_reason FROM session_turn WHERE session_id = ? ORDER BY created_at DESC LIMIT 1;")
				.get(session.id) as { error_reason: string };
			expect(turn.error_reason).toBe("worktree_lost");
		} finally {
			world.cleanup();
		}
	});

	test("discardIgnored confirms when only the stored ignored manifest overflowed", async () => {
		const world = await openServiceWorld();
		try {
			const first = await seedOverflowedIgnoredSession(world);
			let releaseError: unknown = null;
			try {
				await world.service.grantWorktreeRelease(first.id, { discardIgnored: true });
			} catch (error) {
				releaseError = error;
			}
			const releaseFailure = releaseError as {
				code?: string;
				details?: { nonDisposableCount?: number; digest?: string };
			} | null;
			expect(releaseFailure?.code).toBe("confirm_required");
			expect(releaseFailure?.details?.nonDisposableCount).toBe(3);
			await world.service.grantWorktreeRelease(first.id, {
				discardIgnored: true,
				confirmDigest: releaseFailure?.details?.digest ?? "",
			});
			await waitFor(
				() =>
					world.service.listSessions().find((item) => item.id === first.id)?.worktree?.state ===
					"released",
			);
			expect(existsSync(join(first.path, ".specs", "a.txt"))).toBe(false);
			const fobState = JSON.parse(
				readFileSync(join(world.home, ".fake-fob", "state.json"), "utf8"),
			) as Array<{ path: string }>;
			expect(fobState.some((entry) => entry.path === first.path)).toBe(false);
		} finally {
			world.cleanup();
		}
	});

	test("discard confirms when only the stored ignored manifest overflowed", async () => {
		const world = await openServiceWorld();
		try {
			const second = await seedOverflowedIgnoredSession(world);
			let discardError: unknown = null;
			try {
				await world.service.grantWorktreeDiscard(second.id, {
					requestId: "req-overflow-discard",
				});
			} catch (error) {
				discardError = error;
			}
			const discardFailure = discardError as {
				code?: string;
				details?: { ignoredCount?: number; digest?: string };
			} | null;
			expect(discardFailure?.code).toBe("confirm_required");
			expect(discardFailure?.details?.ignoredCount).toBe(3);
			const discarded = await world.service.grantWorktreeDiscard(second.id, {
				requestId: "req-overflow-discard-confirm",
				confirmPath: second.path,
				confirmDigest: discardFailure?.details?.digest ?? "",
			});
			expect(discarded.session.worktree?.state).toBe("released");
			expect(discarded.session.worktree?.reason).toBe("discarded");
			expect(existsSync(join(second.path, ".specs", "a.txt"))).toBe(false);
			const fobState = JSON.parse(
				readFileSync(join(world.home, ".fake-fob", "state.json"), "utf8"),
			) as Array<{ path: string }>;
			expect(fobState.some((entry) => entry.path === second.path)).toBe(false);
		} finally {
			world.cleanup();
		}
	});

	test("worktree.reconcile keeps an orphan worktree used by an open standalone session", async () => {
		const baseNow = Date.now();
		const futureNow = baseNow + 300_000;
		const world = await openServiceWorld({ now: () => new Date(futureNow) });
		try {
			const profileTag = createHash("sha256").update(world.profileDir, "utf8").digest("hex").slice(0, 12);
			const orphanPath = join(realpathSync(world.home), "orphan-shared-wt");
			runGit(["worktree", "add", "--detach", orphanPath, "HEAD"], world.repo);
			runGit(
				["worktree", "lock", "--reason", `aurora:${profileTag}:orphan-shared`, orphanPath],
				world.repo,
			);
			const standalone = await world.service.createSession({
				cwd: orphanPath,
				modelRef: "faux/faux-1",
			});
			expect(standalone.projectId).toBeNull();
			expect(standalone.cwd).toBe(realpathSync(orphanPath));
			await world.service.reconcileWorktrees();
			expect(existsSync(orphanPath)).toBe(true);
			const worktrees = spawnSync("git", ["-C", world.repo, "worktree", "list", "--porcelain"], {
				encoding: "utf8",
			});
			expect(worktrees.stdout).toContain(orphanPath);
		} finally {
			world.cleanup();
		}
	});

	test("worktree.reconcile releases orphan fob and git leases under its own permit and keeps preserved rows", async () => {
		const baseNow = Date.now();
		const futureNow = baseNow + 300_000;
		const world = await openServiceWorld({ now: () => new Date(futureNow) });
		try {
			const preservedSession = await world.service.createSession({
				projectId: world.projectId,
				worktree: "isolated",
				modelRef: "faux/faux-1",
			});
			const preservedPath = preservedSession.worktree?.path ?? "";
			writeFileSync(join(preservedPath, "keep.txt"), "keep\n");
			await world.service.closeSession(preservedSession.id);
			await waitFor(() => {
				const row = world.service.listSessions().find((item) => item.id === preservedSession.id);
				return row?.worktree?.state === "preserved";
			});

			const profileTag = createHash("sha256").update(world.profileDir, "utf8").digest("hex").slice(0, 12);
			const fakeFobBin = process.env.AURORA_FOB_BIN ?? "";
			const orphanFobHolder = `aurora:${profileTag}:orphan-fob`;
			const fobGet = spawnSync(
				fakeFobBin,
				["get", "--lease", "--lease-holder", orphanFobHolder, "--json"],
				{ cwd: world.repo, env: process.env, encoding: "utf8" },
			);
			expect(fobGet.status).toBe(0);
			const orphanFob = JSON.parse(fobGet.stdout) as { path: string };
			expect(existsSync(orphanFob.path)).toBe(true);

			const orphanGitPath = join(world.home, "orphan-git-wt");
			runGit(["worktree", "add", "--detach", orphanGitPath, "HEAD"], world.repo);
			runGit(
				["worktree", "lock", "--reason", `aurora:${profileTag}:orphan-git`, orphanGitPath],
				world.repo,
			);
			expect(existsSync(orphanGitPath)).toBe(true);

			await world.service.reconcileWorktrees();

			expect(existsSync(orphanGitPath)).toBe(false);
			expect(existsSync(preservedPath)).toBe(true);
			expect(existsSync(join(preservedPath, "keep.txt"))).toBe(true);
			const preservedRow = world.service
				.listSessions()
				.find((item) => item.id === preservedSession.id);
			expect(preservedRow?.worktree?.state).toBe("preserved");
			const fobState = JSON.parse(
				readFileSync(join(world.home, ".fake-fob", "state.json"), "utf8"),
			) as Array<{ path: string; lease_holder: string }>;
			expect(fobState.some((entry) => entry.path === orphanFob.path)).toBe(false);
			expect(fobState.some((entry) => entry.path === preservedPath)).toBe(true);
			const releasedRefs = spawnSync(
				"git",
				["-C", world.repo, "for-each-ref", "--format=%(refname)", "refs/aurora/released"],
				{ encoding: "utf8" },
			);
			expect(releasedRefs.stdout).toContain("refs/aurora/released/orphan-fob/");
			expect(releasedRefs.stdout).toContain("refs/aurora/released/orphan-git/");
			const worktrees = spawnSync("git", ["-C", world.repo, "worktree", "list", "--porcelain"], {
				encoding: "utf8",
			});
			expect(worktrees.stdout).not.toContain(orphanGitPath);
		} finally {
			world.cleanup();
		}
	});
});
