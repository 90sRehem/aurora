import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { auditAuroraPath } from "@aurora/runner";
import {
	accessSync,
	constants as fsConstants,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	unlinkSync,
	type BigIntStats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { assertEffectPermitOpen, type EffectPermit } from "../effect-context";
import { AppError } from "../errors";
import { gitRunAsync } from "../git-runner";
import { isSensitiveName, isSensitivePath } from "../sensitive";

export type WorktreeProvider = "fob" | "git";
export type LeaseLiveness = "live" | "gone" | "error";

export type IgnoredManifestEntry = readonly [
	path: string,
	ino: string,
	size: number,
	ctimeNs: string,
];

export type IgnoredManifest =
	| { readonly entries: readonly IgnoredManifestEntry[] }
	| { readonly overflow: true };

export type WorktreeLease = {
	readonly provider: WorktreeProvider;
	readonly projectId: string;
	readonly sessionId: string;
	readonly path: string;
	readonly label: string;
	readonly leaseId: string;
	readonly leaseHolder: string;
	readonly rootIdentity: string;
	readonly gitDir: string;
	readonly commonDir: string;
	readonly baseSha: string;
	readonly ignoredManifest: IgnoredManifest;
};

export type WorktreeSettings = {
	readonly disposableIgnored: readonly string[];
	readonly disposablePolicy: "clean" | "keep";
};

export type AcquireInput = {
	readonly projectId: string;
	readonly sessionId: string;
	readonly projectRoot: string;
	readonly defaultBranch: string;
	readonly profileDir: string;
	readonly profileTag: string;
	readonly settings: WorktreeSettings;
	readonly env?: Record<string, string | undefined>;
};

export type ProbeInput = {
	readonly provider: WorktreeProvider;
	readonly projectRoot: string;
	readonly path: string;
	readonly leaseId: string;
	readonly leaseHolder: string;
	readonly env?: Record<string, string | undefined>;
};

export type ReleaseOptions = {
	readonly projectId: string;
	readonly sessionId: string;
	readonly projectRoot: string;
	readonly profileDir: string;
	readonly lease: WorktreeLease;
	readonly settings: WorktreeSettings;
	readonly sharedCwd: boolean;
	readonly discardIgnored?: boolean;
	readonly confirmDigest?: string;
	readonly env?: Record<string, string | undefined>;
	readonly now?: () => number;
};

export type ConfirmIgnoredBody = {
	readonly nonDisposable: readonly {
		readonly path: string;
		readonly size: number;
		readonly ctime: number;
		readonly sensitive: boolean;
	}[];
	readonly nonDisposableCount: number;
	readonly disposableCount: number;
	readonly nestedRepositories: readonly string[];
	readonly digest: string;
};

export type ConfirmDiscardBody = {
	readonly changed: readonly string[];
	readonly changedCount: number;
	readonly unlandedCommits: number;
	readonly ignored: readonly {
		readonly path: string;
		readonly size: number;
		readonly sensitive: boolean;
	}[];
	readonly ignoredCount: number;
	readonly nestedRepositories: readonly string[];
	readonly digest: string;
};

export type ReleaseOutcome =
	| {
			readonly kind: "released";
			readonly reason: "released" | "discarded" | "handed_off" | "external_return";
			readonly recoveryRef?: string;
			readonly removedIgnored?: readonly string[];
	  }
	| {
			readonly kind: "preserved";
			readonly reason: string;
			readonly removedIgnored?: readonly string[];
	  }
	| { readonly kind: "confirm_required"; readonly body: ConfirmIgnoredBody | ConfirmDiscardBody }
	| { readonly kind: "state_changed"; readonly body: ConfirmIgnoredBody | ConfirmDiscardBody }
	| { readonly kind: "nested_repository"; readonly paths: readonly string[] }
	| { readonly kind: "too_many_ignored"; readonly count: number }
	| { readonly kind: "worktree_in_use" }
	| { readonly kind: "confirm_mismatch" }
	| { readonly kind: "ready" }
	| { readonly kind: "discard_failed"; readonly reason: string };

export type ReconcileInput = {
	readonly projectId: string;
	readonly projectRoot: string;
	readonly profileDir: string;
	readonly profileTag: string;
	readonly settings: WorktreeSettings;
	readonly liveLeaseIds: readonly string[];
	readonly livePaths: readonly { readonly path: string; readonly holder: string }[];
	readonly liveCwds?: readonly { readonly sessionId: string; readonly cwd: string }[];
	readonly closedLeases: readonly WorktreeLease[];
	readonly env?: Record<string, string | undefined>;
	readonly now?: () => number;
	readonly logger?: (line: string) => void;
};

export type OrphanLease = {
	readonly provider: WorktreeProvider;
	readonly projectId: string;
	readonly sessionId: string;
	readonly path: string;
	readonly leaseId: string;
	readonly leaseHolder: string;
	readonly outcome: ReleaseOutcome;
};

export type WorktreePool = {
	acquire(permit: EffectPermit, input: AcquireInput): Promise<WorktreeLease>;
	probe(lease: ProbeInput): Promise<LeaseLiveness>;
	release(permit: EffectPermit, options: ReleaseOptions): Promise<ReleaseOutcome>;
	inspectRelease(options: ReleaseOptions): Promise<ReleaseOutcome>;
	inspectDiscard(options: ReleaseOptions & { readonly confirmPath: string }): Promise<ReleaseOutcome>;
	discard(
		permit: EffectPermit,
		options: ReleaseOptions & { readonly confirmPath: string },
	): Promise<ReleaseOutcome>;
	reconcile(permit: EffectPermit, input: ReconcileInput): Promise<readonly OrphanLease[]>;
};

type CommandResult = {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
};

const FOB_GET_TIMEOUT_MS = 120_000;
const FOB_STATUS_TIMEOUT_MS = 10_000;
const FOB_RETURN_TIMEOUT_MS = 60_000;
const MAX_MANIFEST_ENTRIES = 500;
const MAX_WALK_ENTRIES = 100_000;
const MAX_CONFIRM_CHANGED = 50;
const MAX_CONFIRM_IGNORED = 200;
const MAX_CONFIRM_DISCARD_LIST = 50;
const MAX_CONFIRM_DISCARD_IGNORED = 200;
const RECONCILE_AGE_MS = 150_000;
const ZERO_OID = "0000000000000000000000000000000000000000";

type FobEntry = {
	readonly name?: string;
	readonly path?: string;
	readonly status?: string;
	readonly lease_id?: string;
	readonly lease_holder?: string;
	readonly leased_at?: string;
	readonly processes?: readonly { readonly pid?: number; readonly name?: string }[];
};

type IgnoredEntryInfo = {
	readonly path: string;
	readonly ino: string;
	readonly size: number;
	readonly ctimeNs: string;
	readonly sensitive: boolean;
};

type IgnoredInspection = {
	readonly statusOk: boolean;
	readonly statusBytes: string;
	readonly statusPaths: readonly string[];
	readonly ignoredPaths: readonly string[];
	readonly disposableDirs: readonly string[];
	readonly entries: readonly IgnoredEntryInfo[];
	readonly nestedRepositories: readonly string[];
	readonly overflow: boolean;
};

type ResolvedFob = {
	readonly binary: string;
};

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function rootIdentityOf(stats: { readonly ino: bigint; readonly birthtimeNs: bigint }): string {
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

function isSameOrAncestor(ancestor: string, candidate: string): boolean {
	return ancestor === candidate || candidate.startsWith(`${ancestor}/`);
}

function runProcess(
	command: string,
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly env: Record<string, string | undefined>;
		readonly timeoutMs: number;
		readonly maxStdoutBytes?: number;
		readonly maxStderrBytes?: number;
	},
): Promise<CommandResult> {
	const maxStdout = options.maxStdoutBytes ?? 2 * 1024 * 1024;
	const maxStderr = options.maxStderrBytes ?? 256 * 1024;
	return new Promise((resolvePromise) => {
		let settled = false;
		let timedOut = false;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(command, [...args], {
				cwd: options.cwd,
				env: options.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolvePromise({
				exitCode: null,
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
				timedOut: false,
			});
			return;
		}
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// The process is already gone.
			}
		}, options.timeoutMs);
		timer.unref?.();
		const finish = (exitCode: number | null, extra?: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const stderr = Buffer.concat(stderrChunks).toString("utf8");
			resolvePromise({
				exitCode,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: extra === undefined ? stderr : `${stderr}${extra}`,
				timedOut,
			});
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			if (stdoutBytes >= maxStdout) return;
			const remaining = maxStdout - stdoutBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stdoutBytes += slice.length;
			stdoutChunks.push(slice);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= maxStderr) return;
			const remaining = maxStderr - stderrBytes;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrBytes += slice.length;
			stderrChunks.push(slice);
		});
		child.once("error", (error) => {
			finish(127, error.message);
		});
		child.once("close", (code) => {
			finish(code);
		});
	});
}

function fobEnv(env: Record<string, string | undefined>): Record<string, string> {
	const output: Record<string, string> = {
		GIT_TERMINAL_PROMPT: "0",
	};
	for (const name of ["PATH", "HOME", "USER", "LANG", "SSH_AUTH_SOCK"]) {
		const value = env[name];
		if (value !== undefined) output[name] = value;
	}
	return output;
}

function isExecutable(path: string): boolean {
	try {
		accessSync(path, fsConstants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

const fobProbeCache = new Map<string, boolean>();

async function resolveFob(
	env: Record<string, string | undefined>,
): Promise<ResolvedFob | null> {
	const explicit = (env.AURORA_FOB_BIN ?? "").trim();
	const candidates: string[] = [];
	if (explicit !== "") candidates.push(explicit);
	const home = env.HOME ?? homedir();
	const pathValue = env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
	for (const segment of pathValue.split(":")) {
		if (segment !== "") candidates.push(join(segment, "fob"));
	}
	candidates.push(join(home, ".local", "bin", "fob"));
	for (const candidate of candidates) {
		if (!isExecutable(candidate)) continue;
		const cached = fobProbeCache.get(candidate);
		if (cached === true) return { binary: candidate };
		if (cached === false && candidate !== explicit) continue;
		const probe = await runProcess(candidate, ["--version"], {
			cwd: "/",
			env: fobEnv(env),
			timeoutMs: 3000,
		});
		const ok = probe.exitCode === 0;
		fobProbeCache.set(candidate, ok);
		if (ok) return { binary: candidate };
		if (candidate === explicit) return { binary: candidate };
	}
	return null;
}

export function resetWorktreePoolCachesForTests(): void {
	fobProbeCache.clear();
}

function parseJsonOutput(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (trimmed === "") return null;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		const lines = trimmed.split("\n").toReversed();
		for (const line of lines) {
			const candidate = line.trim();
			if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
			try {
				return JSON.parse(candidate) as unknown;
			} catch {
				// Keep looking for the JSON line.
			}
		}
		return null;
	}
}

function parseFobEntries(stdout: string): readonly FobEntry[] | null {
	const parsed = parseJsonOutput(stdout);
	if (Array.isArray(parsed)) {
		return parsed.filter((item): item is FobEntry => typeof item === "object" && item !== null);
	}
	if (typeof parsed === "object" && parsed !== null) {
		const list = (parsed as { worktrees?: unknown }).worktrees;
		if (Array.isArray(list)) {
			return list.filter((item): item is FobEntry => typeof item === "object" && item !== null);
		}
	}
	return null;
}

function parseFobGet(stdout: string): {
	readonly path: string;
	readonly leaseId: string;
	readonly leaseHolder: string | null;
} | null {
	const parsed = parseJsonOutput(stdout);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	const path = record.path;
	const leaseId = record.lease_id;
	const leaseHolder = record.lease_holder;
	if (
		typeof path !== "string" ||
		path === "" ||
		typeof leaseId !== "string" ||
		leaseId === ""
	) {
		return null;
	}
	return {
		path,
		leaseId,
		leaseHolder: typeof leaseHolder === "string" && leaseHolder !== "" ? leaseHolder : null,
	};
}

function classifyAcquireFailure(result: CommandResult): {
	readonly detail:
		| "fetch_failed"
		| "pool_exhausted"
		| "not_a_repository"
		| "timeout"
		| "driver_failed";
	readonly diagnostic: string;
} {
	const stderr = result.stderr.slice(-2048);
	if (result.timedOut) {
		return { detail: "timeout", diagnostic: stderr };
	}
	if (stderr.includes("fetch failed")) {
		return { detail: "fetch_failed", diagnostic: stderr };
	}
	if (stderr.includes("in use or dirty (max_trees")) {
		return { detail: "pool_exhausted", diagnostic: stderr };
	}
	if (stderr.includes("not in a git repository")) {
		return { detail: "not_a_repository", diagnostic: stderr };
	}
	return { detail: "driver_failed", diagnostic: stderr };
}

function gitDirPointerOf(root: string): string | null {
	try {
		const gitPath = join(root, ".git");
		const info = lstatSync(gitPath);
		if (info.isDirectory()) return gitPath;
		if (!info.isFile() && !info.isSymbolicLink()) return null;
		const text = readFileSync(gitPath, "utf8");
		const match = text.match(/^gitdir:\s*(.+)$/m);
		const target = match?.[1]?.trim() ?? "";
		if (target === "") return null;
		return isAbsolute(target) ? resolve(target) : resolve(root, target);
	} catch {
		return null;
	}
}

function safeLstat(root: string, relPath: string): BigIntStats | null {
	const segments = relPath.split("/").filter((segment) => segment !== "" && segment !== ".");
	let current = root;
	try {
		for (let index = 0; index < segments.length; index += 1) {
			const segment = segments[index];
			if (segment === undefined) return null;
			current = join(current, segment);
			const stats = lstatSync(current, { bigint: true });
			if (index < segments.length - 1) {
				if (!stats.isDirectory() || stats.isSymbolicLink()) return null;
			} else {
				return stats;
			}
		}
	} catch {
		return null;
	}
	return null;
}

function isMountPoint(path: string): boolean {
	try {
		const lines = readFileSync("/proc/self/mountinfo", "utf8").split("\n");
		const target = realpathSync(path);
		for (const line of lines) {
			const parts = line.split(" ");
			const mountPoint = parts[4];
			if (mountPoint === undefined) continue;
			if (mountPoint.replaceAll("\\040", " ") === target) return true;
		}
	} catch {
		return false;
	}
	return false;
}

function isAllowedDisposableChild(name: string): boolean {
	if (
		name === ".package-lock.json" ||
		name === ".yarn-integrity" ||
		name === ".modules.yaml"
	) {
		return true;
	}
	if (name.startsWith(".bun")) return true;
	return name.endsWith(".tsbuildinfo");
}

function parsePorcelainStatus(stdout: string): readonly string[] {
	const tokens = stdout.split("\0");
	const paths: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (token.length < 4) continue;
		const status = token.slice(0, 2);
		const path = token.slice(3);
		if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
			index += 1;
		}
		if (path !== "") paths.push(path);
	}
	return paths;
}

function parseGitlinkPaths(stdout: string): readonly string[] {
	const paths: string[] = [];
	for (const token of stdout.split("\0")) {
		if (token === "") continue;
		const tab = token.indexOf("\t");
		if (tab === -1) continue;
		const [mode] = token.slice(0, tab).split(" ");
		if (mode !== "160000") continue;
		const path = token.slice(tab + 1).replace(/\/+$/, "");
		if (path !== "") paths.push(path);
	}
	return paths;
}

function parseIgnoredCollapsedPaths(stdout: string): readonly string[] {
	const tokens = stdout.split("\0");
	const paths: string[] = [];
	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (token.length < 4) continue;
		const status = token.slice(0, 2);
		const path = token.slice(3);
		if (status === "!!" && path !== "") {
			paths.push(path.replace(/\/+$/, ""));
		}
	}
	return paths;
}

type WalkState = {
	entries: IgnoredEntryInfo[];
	nested: string[];
	overflow: boolean;
	count: number;
	readonly deadline: number;
	readonly maxEntries: number;
};

function walkIgnoredDirectory(
	root: string,
	relDir: string,
	state: WalkState,
): void {
	if (state.overflow) return;
	let names: string[];
	try {
		names = readdirSync(join(root, relDir));
	} catch {
		return;
	}
	for (const name of names) {
		if (state.overflow) return;
		if (Date.now() > state.deadline || state.count >= state.maxEntries) {
			state.overflow = true;
			return;
		}
		const relPath = relDir === "" ? name : `${relDir}/${name}`;
		state.count += 1;
		let stats: BigIntStats;
		try {
			stats = lstatSync(join(root, relPath), { bigint: true });
		} catch {
			continue;
		}
		if (name.toLowerCase() === ".git") {
			state.nested.push(relPath);
			continue;
		}
		if (stats.isDirectory() && !stats.isSymbolicLink()) {
			walkIgnoredDirectory(root, relPath, state);
			continue;
		}
		state.entries.push({
			path: relPath,
			ino: String(stats.ino),
			size: Number(stats.size),
			ctimeNs: String(stats.ctimeNs),
			sensitive: isSensitivePath(relPath),
		});
	}
}

async function deleteRefExists(
	commonDir: string,
	ref: string,
): Promise<boolean> {
	const result = await gitRunAsync(["show-ref", "--verify", "--quiet", ref], {
		gitDir: commonDir,
		timeoutMs: 2000,
		maxBytes: 1024,
	});
	return result.exitCode === 0;
}

async function createOnlyRef(
	commonDir: string,
	refPrefix: string,
	sha: string,
): Promise<string | null> {
	for (let index = 1; index <= 999; index += 1) {
		const ref = `${refPrefix}/${index}`;
		if (await deleteRefExists(commonDir, ref)) continue;
		const result = await gitRunAsync(["update-ref", ref, sha, ZERO_OID], {
			gitDir: commonDir,
			timeoutMs: 5000,
			maxBytes: 4096,
		});
		if (result.exitCode === 0) return ref;
	}
	return null;
}

async function verifyDisposableDirectory(
	root: string,
	gitDir: string,
	relDir: string,
): Promise<boolean> {
	const safe = safeLstat(root, relDir);
	if (safe === null || !safe.isDirectory() || safe.isSymbolicLink()) return false;
	const parts = relDir.split("/");
	let prefix = "";
	for (const part of parts) {
		prefix = prefix === "" ? part : `${prefix}/${part}`;
		const stats = safeLstat(root, prefix);
		if (stats === null || stats.isSymbolicLink()) return false;
		if (prefix !== relDir && !stats.isDirectory()) return false;
	}
	const rootStats = statSync(root, { bigint: true });
	if (safe.dev !== rootStats.dev) return false;
	const full = join(root, relDir);
	if (isMountPoint(full)) return false;
	const tracked = await gitRunAsync(["ls-files", "-z", "--", relDir], {
		gitDir,
		workTree: root,
		timeoutMs: 2000,
		maxBytes: 1024 * 1024,
	});
	if (tracked.exitCode !== 0 || tracked.timedOut || tracked.stdout !== "") return false;
	let names: string[];
	try {
		names = readdirSync(full);
	} catch {
		return false;
	}
	for (const name of names) {
		if (isSensitiveName(name) || isSensitivePath(`${relDir}/${name}`)) return false;
		let childStats: BigIntStats;
		try {
			childStats = lstatSync(join(full, name), { bigint: true });
		} catch {
			return false;
		}
		if (childStats.isFile() && !isAllowedDisposableChild(name)) return false;
	}
	return true;
}

async function inspectIgnored(
	root: string,
	gitDir: string,
	settings: WorktreeSettings,
	options: { readonly maxEntries: number; readonly budgetMs: number },
): Promise<IgnoredInspection> {
	const status = await gitRunAsync(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
		gitDir,
		workTree: root,
		timeoutMs: options.budgetMs,
		maxBytes: 2 * 1024 * 1024,
	});
	const statusOk = status.exitCode === 0 && !status.timedOut && !status.truncated;
	const statusBytes = statusOk ? status.stdout : "";
	const statusPaths = parsePorcelainStatus(statusBytes);
	const ignoredStatus = await gitRunAsync(
		[
			"status",
			"--porcelain=v1",
			"-z",
			"--ignored=matching",
			"--untracked-files=normal",
		],
		{
			gitDir,
			workTree: root,
			timeoutMs: options.budgetMs,
			maxBytes: 2 * 1024 * 1024,
		},
	);
	const ignoredStatusOk =
		ignoredStatus.exitCode === 0 && !ignoredStatus.timedOut && !ignoredStatus.truncated;
	const ignoredPaths = ignoredStatusOk ? parseIgnoredCollapsedPaths(ignoredStatus.stdout) : [];
	const disposableSet = new Set<string>();
	const state: WalkState = {
		entries: [],
		nested: [],
		overflow: !ignoredStatusOk,
		count: 0,
		deadline: Date.now() + options.budgetMs,
		maxEntries: options.maxEntries,
	};
	const disposableNames = new Set(settings.disposableIgnored);
	for (const ignoredPath of ignoredPaths) {
		if (state.overflow) break;
		const segments = ignoredPath.split("/");
		let candidate: string | null = null;
		let prefix = "";
		for (const segment of segments) {
			prefix = prefix === "" ? segment : `${prefix}/${segment}`;
			if (disposableNames.has(segment)) {
				candidate = prefix;
				break;
			}
		}
		let disposable = false;
		if (candidate !== null) {
			disposable = await verifyDisposableDirectory(root, gitDir, candidate);
			if (disposable) disposableSet.add(candidate);
		}
		if (disposable) continue;
		const stats = safeLstat(root, ignoredPath);
		if (stats === null) continue;
		if (stats.isDirectory() && !stats.isSymbolicLink()) {
			walkIgnoredDirectory(root, ignoredPath, state);
		} else {
			if (state.count >= state.maxEntries || Date.now() > state.deadline) {
				state.overflow = true;
				break;
			}
			state.count += 1;
			state.entries.push({
				path: ignoredPath,
				ino: String(stats.ino),
				size: Number(stats.size),
				ctimeNs: String(stats.ctimeNs),
				sensitive: isSensitivePath(ignoredPath),
			});
		}
	}
	const statusNested: string[] = [];
	for (const statusPath of statusPaths) {
		const trimmed = statusPath.replace(/\/+$/, "");
		if (trimmed === "") continue;
		if (safeLstat(root, `${trimmed}/.git`) !== null) {
			statusNested.push(`${trimmed}/.git`);
		}
	}
	const gitlinks = await gitRunAsync(["ls-files", "-s", "-z"], {
		gitDir,
		workTree: root,
		timeoutMs: options.budgetMs,
		maxBytes: 2 * 1024 * 1024,
	});
	const gitlinksOk = gitlinks.exitCode === 0 && !gitlinks.timedOut && !gitlinks.truncated;
	const gitlinkNested: string[] = [];
	if (gitlinksOk) {
		for (const gitlinkPath of parseGitlinkPaths(gitlinks.stdout)) {
			if (safeLstat(root, `${gitlinkPath}/.git`) !== null) {
				gitlinkNested.push(`${gitlinkPath}/.git`);
			}
		}
	}
	return {
		statusOk,
		statusBytes,
		statusPaths,
		ignoredPaths,
		disposableDirs: [...disposableSet].toSorted(),
		entries: state.entries,
		nestedRepositories: [...new Set([...state.nested, ...statusNested, ...gitlinkNested])].toSorted(),
		overflow: state.overflow || !gitlinksOk,
	};
}

function manifestFromEntries(entries: readonly IgnoredEntryInfo[]): IgnoredManifest {
	if (entries.length > MAX_MANIFEST_ENTRIES) {
		return { overflow: true };
	}
	return {
		entries: entries.map(
			(entry) => [entry.path, entry.ino, entry.size, entry.ctimeNs] as const,
		),
	};
}

export function parseIgnoredManifest(raw: string | null): IgnoredManifest {
	if (raw === null || raw === "") {
		return { overflow: true };
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null) return { overflow: true };
		if ((parsed as { overflow?: unknown }).overflow === true) return { overflow: true };
		const entriesRaw = (parsed as { entries?: unknown }).entries;
		if (!Array.isArray(entriesRaw)) return { overflow: true };
		const entries: IgnoredManifestEntry[] = [];
		for (const item of entriesRaw) {
			if (!Array.isArray(item) || item.length !== 4) return { overflow: true };
			const [path, ino, size, ctimeNs] = item as [unknown, unknown, unknown, unknown];
			if (
				typeof path !== "string" ||
				typeof ino !== "string" ||
				typeof size !== "number" ||
				typeof ctimeNs !== "string"
			) {
				return { overflow: true };
			}
			entries.push([path, ino, size, ctimeNs]);
		}
		return { entries };
	} catch {
		return { overflow: true };
	}
}

export function serializeIgnoredManifest(manifest: IgnoredManifest): string {
	if ("overflow" in manifest) return JSON.stringify({ overflow: true });
	return JSON.stringify({ entries: manifest.entries });
}

function compareManifest(
	manifest: IgnoredManifest,
	current: readonly IgnoredEntryInfo[],
): {
	readonly manifestOverflow: boolean;
	readonly changed: readonly IgnoredEntryInfo[];
	readonly overflow: boolean;
} {
	if ("overflow" in manifest) {
		return { manifestOverflow: true, changed: current, overflow: true };
	}
	const byPath = new Map<string, IgnoredManifestEntry>();
	for (const entry of manifest.entries) {
		byPath.set(entry[0], entry);
	}
	const changed: IgnoredEntryInfo[] = [];
	for (const entry of current) {
		const stored = byPath.get(entry.path);
		if (
			stored === undefined ||
			stored[1] !== entry.ino ||
			stored[2] !== entry.size ||
			stored[3] !== entry.ctimeNs
		) {
			changed.push(entry);
		}
	}
	return { manifestOverflow: false, changed, overflow: false };
}

function ftimeOf(ctimeNs: string): number {
	const value = Number(BigInt(ctimeNs) / 1_000_000n);
	return Number.isFinite(value) ? value : 0;
}

function digestIgnoredRelease(input: {
	readonly head: string;
	readonly statusBytes: string;
	readonly changed: readonly IgnoredEntryInfo[];
	readonly nested: readonly string[];
}): string {
	const tuples = input.changed
		.map((entry) => [entry.path, entry.ino, entry.size, entry.ctimeNs] as const)
		.toSorted((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
	return sha256Hex(
		JSON.stringify({
			head: input.head,
			status: input.statusBytes,
			entries: tuples,
			nested: [...input.nested].toSorted(),
		}),
	);
}

function digestDiscard(input: {
	readonly head: string;
	readonly statusBytes: string;
	readonly ignoredEntries: readonly IgnoredEntryInfo[];
	readonly disposableDirs: readonly string[];
	readonly nested: readonly string[];
}): string {
	const tuples = input.ignoredEntries
		.map((entry) => [entry.path, entry.ino, entry.size, entry.ctimeNs] as const)
		.toSorted((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
	return sha256Hex(
		JSON.stringify({
			head: input.head,
			status: input.statusBytes,
			ignored: tuples,
			disposable: [...input.disposableDirs].toSorted(),
			nested: [...input.nested].toSorted(),
		}),
	);
}

function confirmIgnoredBody(
	inspection: IgnoredInspection,
	changed: readonly IgnoredEntryInfo[],
	head: string,
): ConfirmIgnoredBody {
	const sorted = [...changed].toSorted((left, right) => {
		if (left.sensitive !== right.sensitive) return left.sensitive ? -1 : 1;
		return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
	});
	const listed = sorted.slice(0, MAX_CONFIRM_IGNORED).map((entry) => ({
		path: entry.path,
		size: entry.size,
		ctime: ftimeOf(entry.ctimeNs),
		sensitive: entry.sensitive,
	}));
	return {
		nonDisposable: listed,
		nonDisposableCount: changed.length,
		disposableCount: inspection.disposableDirs.length,
		nestedRepositories: inspection.nestedRepositories,
		digest: digestIgnoredRelease({
			head,
			statusBytes: inspection.statusBytes,
			changed,
			nested: inspection.nestedRepositories,
		}),
	} as ConfirmIgnoredBody;
}

function buildDiscardBody(input: {
	readonly inspection: IgnoredInspection;
	readonly head: string;
	readonly unlandedCommits: number;
}): ConfirmDiscardBody {
	const nonDisposable = input.inspection.entries;
	const ignoredList: { path: string; size: number; sensitive: boolean }[] = [];
	for (const entry of nonDisposable.slice(0, MAX_CONFIRM_DISCARD_LIST)) {
		ignoredList.push({
			path: entry.path,
			size: entry.size,
			sensitive: entry.sensitive,
		});
	}
	if (ignoredList.length < MAX_CONFIRM_DISCARD_LIST) {
		for (const dir of input.inspection.disposableDirs) {
			if (ignoredList.length >= MAX_CONFIRM_DISCARD_LIST) break;
			ignoredList.push({ path: dir, size: 0, sensitive: isSensitivePath(dir) });
		}
	}
	return {
		changed: input.inspection.statusPaths.slice(0, MAX_CONFIRM_CHANGED),
		changedCount: input.inspection.statusPaths.length,
		unlandedCommits: input.unlandedCommits,
		ignored: ignoredList,
		ignoredCount: nonDisposable.length + input.inspection.disposableDirs.length,
		nestedRepositories: input.inspection.nestedRepositories,
		digest: digestDiscard({
			head: input.head,
			statusBytes: input.inspection.statusBytes,
			ignoredEntries: nonDisposable,
			disposableDirs: input.inspection.disposableDirs,
			nested: input.inspection.nestedRepositories,
		}),
	};
}

async function fobStatusEntries(
	fob: ResolvedFob,
	projectRoot: string,
	env: Record<string, string | undefined>,
): Promise<{ readonly entries: readonly FobEntry[] | null; readonly result: CommandResult }> {
	const result = await runProcess(fob.binary, ["status", "--json"], {
		cwd: projectRoot,
		env: fobEnv(env),
		timeoutMs: FOB_STATUS_TIMEOUT_MS,
	});
	if (result.exitCode !== 0 || result.timedOut) {
		return { entries: null, result };
	}
	return { entries: parseFobEntries(result.stdout), result };
}

async function runFobReturn(
	fob: ResolvedFob,
	projectRoot: string,
	env: Record<string, string | undefined>,
	input: {
		readonly path: string;
		readonly leaseId: string;
		readonly leaseHolder: string;
		readonly force?: boolean;
	},
): Promise<CommandResult> {
	const args = ["return"];
	if (input.force === true) args.push("--force");
	args.push(
		"--if-lease-id",
		input.leaseId,
		"--if-lease-holder",
		input.leaseHolder,
		input.path,
	);
	return await runProcess(fob.binary, args, {
		cwd: projectRoot,
		env: fobEnv(env),
		timeoutMs: FOB_RETURN_TIMEOUT_MS,
	});
}

type GitWorktreeEntry = {
	readonly path: string;
	readonly lockedReason: string | null;
	readonly head: string;
};

async function listGitWorktrees(projectRoot: string): Promise<{
	readonly ok: boolean;
	readonly worktrees: readonly GitWorktreeEntry[];
}> {
	const gitDir = gitDirPointerOf(projectRoot) ?? join(projectRoot, ".git");
	const result = await gitRunAsync(["worktree", "list", "--porcelain"], {
		gitDir,
		workTree: projectRoot,
		timeoutMs: 5000,
		maxBytes: 1024 * 1024,
	});
	if (result.exitCode !== 0 || result.timedOut || result.truncated) {
		return { ok: false, worktrees: [] };
	}
	const blocks = result.stdout.split(/\n\n+/);
	const worktrees: GitWorktreeEntry[] = [];
	for (const block of blocks) {
		let path = "";
		let lockedReason: string | null = null;
		let head = "";
		for (const line of block.split("\n")) {
			if (line.startsWith("worktree ")) path = line.slice("worktree ".length).trim();
			else if (line.startsWith("locked")) {
				lockedReason = line.slice("locked".length).trim();
			} else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
		}
		if (path !== "") worktrees.push({ path, lockedReason, head });
	}
	return { ok: true, worktrees };
}

async function processesUnderPath(path: string): Promise<readonly number[]> {
	const pids: number[] = [];
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return pids;
	}
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const target = readlinkSync(`/proc/${entry}/cwd`);
			if (target === path || target.startsWith(`${path}/`)) {
				pids.push(Number(entry));
			}
		} catch {
			// The process may have exited or belongs to another user.
		}
	}
	return pids;
}

async function resolveGitWorktreesDir(
	env: Record<string, string | undefined>,
	profileDir: string,
): Promise<string> {
	const home = env.HOME ?? homedir();
	const xdg = env.XDG_DATA_HOME !== undefined && env.XDG_DATA_HOME !== ""
		? env.XDG_DATA_HOME
		: join(home, ".local", "share");
	const raw =
		env.AURORA_WORKTREES_DIR !== undefined && env.AURORA_WORKTREES_DIR !== ""
			? env.AURORA_WORKTREES_DIR
			: join(xdg, "aurora-worktrees");
	const resolved = resolve(raw);
	const profileResolved = resolve(profileDir);
	let profileReal = profileResolved;
	let dirReal = resolved;
	try {
		profileReal = realpathSync(profileDir);
	} catch {
		profileReal = profileResolved;
	}
	try {
		dirReal = realpathSync(resolved);
	} catch {
		dirReal = resolved;
	}
	if (
		resolved === profileResolved ||
		dirReal === profileReal ||
		isSameOrAncestor(resolved, profileResolved) ||
		isSameOrAncestor(profileResolved, resolved) ||
		isSameOrAncestor(dirReal, profileReal) ||
		isSameOrAncestor(profileReal, dirReal)
	) {
		throw new AppError(
			"worktree_acquire_failed",
			"The git worktrees directory is inside the daemon profile.",
			502,
			{ detail: "invalid_worktrees_dir", diagnostic: "worktrees_dir_inside_profile" },
		);
	}
	auditAuroraPath(resolved);
	return resolved;
}

async function acquireGit(
	input: AcquireInput,
	env: Record<string, string | undefined>,
): Promise<WorktreeLease> {
	const worktreesDir = await resolveGitWorktreesDir(env, input.profileDir);
	const path = join(worktreesDir, input.projectId, input.sessionId);
	const gitDir = gitDirPointerOf(input.projectRoot) ?? join(input.projectRoot, ".git");
	const holder = `aurora:${input.profileTag}:${input.sessionId}`;
	const add = await gitRunAsync(
		["worktree", "add", "--detach", path, input.defaultBranch],
		{ gitDir, workTree: input.projectRoot, timeoutMs: 120_000, maxBytes: 1024 * 1024 },
	);
	if (add.exitCode !== 0 || add.timedOut) {
		throw new AppError(
			"worktree_acquire_failed",
			"The git worktree could not be created.",
			502,
			{
				detail: add.timedOut ? "timeout" : "driver_failed",
				diagnostic: add.stderr.slice(-2048),
			},
		);
	}
	const lock = await gitRunAsync(
		["worktree", "lock", "--reason", holder, path],
		{ gitDir, workTree: input.projectRoot, timeoutMs: 10_000, maxBytes: 1024 * 1024 },
	);
	if (lock.exitCode !== 0 || lock.timedOut) {
		await gitRunAsync(["worktree", "remove", path], {
			gitDir,
			workTree: input.projectRoot,
			timeoutMs: 10_000,
			maxBytes: 1024 * 1024,
		});
		throw new AppError(
			"worktree_acquire_failed",
			"The git worktree could not be locked.",
			502,
			{ detail: "driver_failed", diagnostic: lock.stderr.slice(-2048) },
		);
	}
	const cleanupLocked = async (): Promise<void> => {
		await gitRunAsync(["worktree", "unlock", path], {
			gitDir,
			workTree: input.projectRoot,
			timeoutMs: 10_000,
			maxBytes: 1024 * 1024,
		});
		await gitRunAsync(["worktree", "remove", path], {
			gitDir,
			workTree: input.projectRoot,
			timeoutMs: 10_000,
			maxBytes: 1024 * 1024,
		});
	};
	try {
		const leaseId = `wtl_${randomBytes(12).toString("hex")}`;
		const commonRaw = await gitRunAsync(["rev-parse", "--git-common-dir"], {
			gitDir,
			workTree: input.projectRoot,
			timeoutMs: 5000,
			maxBytes: 4096,
		});
		const commonDir =
			commonRaw.exitCode === 0
				? resolve(input.projectRoot, commonRaw.stdout.trim())
				: gitDir;
		const worktreeGitDir = gitDirPointerOf(path);
		if (worktreeGitDir === null) {
			throw new AppError(
				"worktree_acquire_failed",
				"The git worktree has no .git pointer.",
				502,
				{ detail: "invalid_path", diagnostic: "missing_git_pointer" },
			);
		}
		const base = await gitRunAsync(["rev-parse", "HEAD"], {
			gitDir: worktreeGitDir,
			workTree: path,
			timeoutMs: 5000,
			maxBytes: 4096,
		});
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(path, { bigint: true });
		} catch {
			throw new AppError(
				"worktree_acquire_failed",
				"The git worktree path is missing.",
				502,
				{ detail: "invalid_path", diagnostic: "missing_path" },
			);
		}
		const inspected = await inspectIgnored(path, worktreeGitDir, input.settings, {
			maxEntries: MAX_MANIFEST_ENTRIES,
			budgetMs: 2000,
		});
		return {
			provider: "git",
			projectId: input.projectId,
			sessionId: input.sessionId,
			path,
			label: "git",
			leaseId,
			leaseHolder: holder,
			rootIdentity: rootIdentityOf(stats),
			gitDir: worktreeGitDir,
			commonDir,
			baseSha: base.exitCode === 0 ? base.stdout.trim() : "",
			ignoredManifest:
				inspected.overflow || !inspected.statusOk
					? { overflow: true }
					: manifestFromEntries(inspected.entries),
		};
	} catch (error) {
		await cleanupLocked();
		throw error;
	}
}

function invalidAcquirePath(diagnostic: string): AppError {
	return new AppError(
		"worktree_acquire_failed",
		"The worktree path returned by the driver is invalid.",
		502,
		{ detail: "invalid_path", diagnostic },
	);
}

async function acquireFob(
	fob: ResolvedFob,
	input: AcquireInput,
	env: Record<string, string | undefined>,
): Promise<WorktreeLease> {
	const holder = `aurora:${input.profileTag}:${input.sessionId}`;
	const getResult = await runProcess(
		fob.binary,
		["get", "--lease", "--lease-holder", holder, "--json"],
		{
			cwd: input.projectRoot,
			env: fobEnv(env),
			timeoutMs: FOB_GET_TIMEOUT_MS,
		},
	);
	if (getResult.exitCode !== 0 || getResult.timedOut) {
		const failure = classifyAcquireFailure(getResult);
		throw new AppError(
			"worktree_acquire_failed",
			"The fob driver could not acquire a worktree.",
			502,
			{ detail: failure.detail, diagnostic: failure.diagnostic },
		);
	}
	const parsed = parseFobGet(getResult.stdout);
	if (parsed === null) {
		throw new AppError(
			"worktree_acquire_failed",
			"The fob driver printed no valid JSON.",
			502,
			{ detail: "driver_failed", diagnostic: getResult.stdout.slice(-2048) },
		);
	}
	const returnInvalid = async (diagnostic: string): Promise<never> => {
		await runFobReturn(fob, input.projectRoot, env, {
			path: parsed.path,
			leaseId: parsed.leaseId,
			leaseHolder: parsed.leaseHolder ?? holder,
		});
		throw invalidAcquirePath(diagnostic);
	};
	if (parsed.leaseHolder === null) {
		return await returnInvalid("lease_holder_missing");
	}
	if (parsed.leaseHolder !== holder) {
		return await returnInvalid("lease_holder_mismatch");
	}
	if (!isAbsolute(parsed.path)) {
		return await returnInvalid("not_absolute");
	}
	let realPath: string;
	try {
		realPath = realpathSync(parsed.path);
	} catch {
		return await returnInvalid("path_missing");
	}
	if (realPath !== parsed.path) {
		return await returnInvalid("not_realpath");
	}
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(realPath, { bigint: true });
	} catch {
		return await returnInvalid("path_missing");
	}
	if (!stats.isDirectory()) {
		return await returnInvalid("not_directory");
	}
	const home = resolve(env.HOME ?? homedir());
	const projectRoot = realpathSync(input.projectRoot);
	if (
		realPath === projectRoot ||
		isSameOrAncestor(realPath, projectRoot) ||
		realPath === home ||
		isSameOrAncestor(realPath, home) ||
		isSameOrAncestor(projectRoot, realPath)
	) {
		return await returnInvalid("path_outside_pool");
	}
	const worktreeGitDir = gitDirPointerOf(realPath);
	if (worktreeGitDir === null) {
		return await returnInvalid("missing_git_pointer");
	}
	const toplevel = await gitRunAsync(["rev-parse", "--show-toplevel"], {
		gitDir: worktreeGitDir,
		workTree: realPath,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	let topReal = "";
	try {
		topReal = realpathSync(toplevel.stdout.trim());
	} catch {
		topReal = toplevel.stdout.trim();
	}
	if (toplevel.exitCode !== 0 || topReal !== realPath) {
		return await returnInvalid("toplevel_mismatch");
	}
	const projectGitDir = gitDirPointerOf(projectRoot) ?? join(projectRoot, ".git");
	const projectCommon = await gitRunAsync(["rev-parse", "--git-common-dir"], {
		gitDir: projectGitDir,
		workTree: projectRoot,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	const worktreeCommon = await gitRunAsync(["rev-parse", "--git-common-dir"], {
		gitDir: worktreeGitDir,
		workTree: realPath,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	if (
		projectCommon.exitCode !== 0 ||
		worktreeCommon.exitCode !== 0 ||
		resolve(projectRoot, projectCommon.stdout.trim()) !==
			resolve(realPath, worktreeCommon.stdout.trim())
	) {
		return await returnInvalid("common_dir_mismatch");
	}
	const branch = await gitRunAsync(["rev-parse", "--abbrev-ref", "HEAD"], {
		gitDir: worktreeGitDir,
		workTree: realPath,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	if (branch.exitCode !== 0 || branch.stdout.trim() !== "HEAD") {
		return await returnInvalid("head_not_detached");
	}
	const base = await gitRunAsync(["rev-parse", "HEAD"], {
		gitDir: worktreeGitDir,
		workTree: realPath,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	const statusEntries = await fobStatusEntries(fob, input.projectRoot, env);
	const matched = statusEntries.entries?.find(
		(entry) => entry.path === realPath && entry.lease_id === parsed.leaseId,
	);
	const slotName =
		typeof matched?.name === "string" && matched.name !== ""
			? matched.name
			: basename(dirname(realPath));
	const inspected = await inspectIgnored(realPath, worktreeGitDir, input.settings, {
		maxEntries: MAX_MANIFEST_ENTRIES,
		budgetMs: 2000,
	});
	return {
		provider: "fob",
		projectId: input.projectId,
		sessionId: input.sessionId,
		path: realPath,
		label: `fob#${slotName}`,
		leaseId: parsed.leaseId,
		leaseHolder: parsed.leaseHolder,
		rootIdentity: rootIdentityOf(stats),
		gitDir: worktreeGitDir,
		commonDir: projectGitDir,
		baseSha: base.exitCode === 0 ? base.stdout.trim() : "",
		ignoredManifest:
			inspected.overflow || !inspected.statusOk
				? { overflow: true }
				: manifestFromEntries(inspected.entries),
	};
}

async function probeLease(lease: ProbeInput): Promise<LeaseLiveness> {
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(lease.path);
	} catch {
		return "gone";
	}
	if (!stats.isDirectory()) return "gone";
	const env = lease.env ?? process.env;
	if (lease.provider === "fob") {
		const fob = await resolveFob(env);
		if (fob === null) return "error";
		const { entries } = await fobStatusEntries(fob, lease.projectRoot, env);
		if (entries === null) return "error";
		const entry = entries.find((candidate) => candidate.path === lease.path);
		if (entry === undefined) return "gone";
		if (entry.lease_id !== lease.leaseId) return "gone";
		return "live";
	}
	const listed = await listGitWorktrees(lease.projectRoot);
	if (!listed.ok || listed.worktrees.length === 0) return "error";
	const entry = listed.worktrees.find((candidate) => candidate.path === lease.path);
	if (entry === undefined) return "gone";
	if (entry.lockedReason !== lease.leaseHolder) return "gone";
	return "live";
}

async function runGitClean(
	root: string,
	gitDir: string,
	paths: readonly string[],
	options: { readonly dryRun: boolean },
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
	if (paths.length === 0) return { ok: true, stdout: "" };
	const args = ["clean", "-fdX"];
	if (options.dryRun) args.push("-n");
	args.push("--");
	for (const path of paths) args.push(`:(literal)${path}`);
	const result = await gitRunAsync(args, {
		gitDir,
		workTree: root,
		timeoutMs: 10_000,
		maxBytes: 1024 * 1024,
	});
	return {
		ok: result.exitCode === 0 && !result.timedOut,
		stdout: result.stdout,
	};
}

async function inspectLeaseCommon(
	options: ReleaseOptions,
	env: Record<string, string | undefined>,
): Promise<
	| { readonly kind: "external_return" }
	| { readonly kind: "in_use" }
	| { readonly kind: "ok"; readonly head: string; readonly dirty: boolean; readonly unlanded: number; readonly inspection: IgnoredInspection }
	| { readonly kind: "error"; readonly reason: string }
> {
	const lease = options.lease;
	if (lease.provider === "fob") {
		const fob = await resolveFob(env);
		if (fob === null) return { kind: "error", reason: "driver_unavailable" };
		const { entries } = await fobStatusEntries(fob, options.projectRoot, env);
		if (entries === null) return { kind: "error", reason: "status_unavailable" };
		const entry = entries.find((candidate) => candidate.path === lease.path);
		if (entry === undefined || entry.lease_id !== lease.leaseId) {
			return { kind: "external_return" };
		}
		if ((entry.processes?.length ?? 0) > 0) return { kind: "in_use" };
	} else {
		const listed = await listGitWorktrees(options.projectRoot);
		if (!listed.ok) return { kind: "error", reason: "worktree_list_failed" };
		const entry = listed.worktrees.find((candidate) => candidate.path === lease.path);
		if (entry === undefined) return { kind: "external_return" };
		if (entry.lockedReason !== lease.leaseHolder) {
			return { kind: "external_return" };
		}
		const pids = await processesUnderPath(lease.path);
		if (pids.length > 0) return { kind: "in_use" };
	}
	const headResult = await gitRunAsync(["rev-parse", "HEAD"], {
		gitDir: lease.gitDir,
		workTree: lease.path,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	const head = headResult.exitCode === 0 ? headResult.stdout.trim() : "";
	const inspection = await inspectIgnored(lease.path, lease.gitDir, options.settings, {
		maxEntries: MAX_WALK_ENTRIES,
		budgetMs: 2000,
	});
	if (!inspection.statusOk) {
		return { kind: "error", reason: "status_unavailable" };
	}
	const dirty = inspection.statusBytes !== "";
	const refs = await gitRunAsync(
		[
			"for-each-ref",
			"--contains",
			"HEAD",
			"--count=1",
			"refs/heads",
			"refs/remotes",
			"refs/tags",
		],
		{
			gitDir: lease.gitDir,
			workTree: lease.path,
			timeoutMs: 5000,
			maxBytes: 4096,
		},
	);
	const reachable = refs.exitCode === 0 && refs.stdout.trim() !== "0" && refs.stdout.trim() !== "";
	let unlanded = reachable ? 0 : 1;
	if (!reachable && lease.baseSha !== "") {
		const count = await gitRunAsync(
			["rev-list", "--count", `${lease.baseSha}..HEAD`],
			{
				gitDir: lease.gitDir,
				workTree: lease.path,
				timeoutMs: 5000,
				maxBytes: 4096,
			},
		);
		if (count.exitCode === 0) {
			const parsed = Number(count.stdout.trim());
			if (Number.isFinite(parsed) && parsed > 0) unlanded = Math.max(unlanded, parsed);
		}
	}
	return { kind: "ok", head, dirty, unlanded, inspection };
}

async function finishRelease(
	options: ReleaseOptions,
	env: Record<string, string | undefined>,
	input: {
		readonly head: string;
		readonly disposableClean: readonly string[];
		readonly confirmedClean: readonly string[];
		readonly discard: boolean;
		readonly recoveryRef: string | null;
	},
): Promise<ReleaseOutcome> {
	const lease = options.lease;
	const cleanPaths = [...new Set([...input.disposableClean, ...input.confirmedClean])];
	if (cleanPaths.length > 0) {
		const clean = await runGitClean(lease.path, lease.gitDir, cleanPaths, {
			dryRun: false,
		});
		if (!clean.ok) {
			return { kind: "preserved", reason: "cache_clean_failed" };
		}
		const leftover = await runGitClean(lease.path, lease.gitDir, cleanPaths, {
			dryRun: true,
		});
		if (!leftover.ok || leftover.stdout.trim() !== "") {
			return { kind: "preserved", reason: "cache_clean_failed" };
		}
	}
	const existingManifestPaths = new Map<string, boolean>();
	if ("entries" in lease.ignoredManifest) {
		for (const entry of lease.ignoredManifest.entries) {
			existingManifestPaths.set(entry[0], safeLstat(lease.path, entry[0]) !== null);
		}
	}
	if (lease.provider === "fob") {
		const fob = await resolveFob(env);
		if (fob === null) return { kind: "preserved", reason: "return_unverified" };
		await runFobReturn(fob, options.projectRoot, env, {
			path: lease.path,
			leaseId: lease.leaseId,
			leaseHolder: lease.leaseHolder,
			force: input.discard,
		});
		const { entries } = await fobStatusEntries(fob, options.projectRoot, env);
		if (entries === null) return { kind: "preserved", reason: "return_unverified" };
		const still = entries.find(
			(entry) => entry.path === lease.path && entry.lease_id === lease.leaseId,
		);
		if (still !== undefined) return { kind: "preserved", reason: "return_unverified" };
	} else {
		const gitDir = gitDirPointerOf(options.projectRoot) ?? join(options.projectRoot, ".git");
		await gitRunAsync(["worktree", "unlock", lease.path], {
			gitDir,
			workTree: options.projectRoot,
			timeoutMs: 10_000,
			maxBytes: 1024 * 1024,
		});
		const removeArgs = ["worktree", "remove"];
		if (input.discard) removeArgs.push("--force");
		removeArgs.push(lease.path);
		await gitRunAsync(removeArgs, {
			gitDir,
			workTree: options.projectRoot,
			timeoutMs: 30_000,
			maxBytes: 1024 * 1024,
		});
		const listed = await listGitWorktrees(options.projectRoot);
		if (!listed.ok || listed.worktrees.some((entry) => entry.path === lease.path)) {
			return { kind: "preserved", reason: "return_unverified" };
		}
	}
	const removedIgnored: string[] = [];
	if (existsSync(lease.path)) {
		for (const [path, existed] of existingManifestPaths) {
			if (existed && safeLstat(lease.path, path) === null) removedIgnored.push(path);
		}
	}
	return {
		kind: "released",
		reason: input.discard ? "discarded" : "released",
		...(input.recoveryRef === null ? {} : { recoveryRef: input.recoveryRef }),
		...(removedIgnored.length === 0 ? {} : { removedIgnored }),
	};
}

async function verifyStableBeforeDestructive(
	lease: WorktreeLease,
	options: ReleaseOptions,
	checked: {
		readonly head: string;
		readonly statusBytes: string;
		readonly entries: readonly IgnoredEntryInfo[];
		readonly nested: readonly string[];
		readonly disposableDirs: readonly string[];
	},
): Promise<boolean> {
	const headResult = await gitRunAsync(["rev-parse", "HEAD"], {
		gitDir: lease.gitDir,
		workTree: lease.path,
		timeoutMs: 5000,
		maxBytes: 4096,
	});
	const head = headResult.exitCode === 0 ? headResult.stdout.trim() : "";
	const inspection = await inspectIgnored(lease.path, lease.gitDir, options.settings, {
		maxEntries: MAX_WALK_ENTRIES,
		budgetMs: 2000,
	});
	if (!inspection.statusOk) return false;
	if (inspection.overflow) return false;
	if (head !== checked.head) return false;
	if (inspection.statusBytes !== checked.statusBytes) return false;
	if (
		digestIgnoredRelease({
			head: checked.head,
			statusBytes: checked.statusBytes,
			changed: checked.entries,
			nested: checked.nested,
		}) !==
		digestIgnoredRelease({
			head,
			statusBytes: inspection.statusBytes,
			changed: inspection.entries,
			nested: inspection.nestedRepositories,
		})
	) {
		return false;
	}
	if (inspection.disposableDirs.join("\0") !== checked.disposableDirs.join("\0")) {
		return false;
	}
	return true;
}

async function runRecoveryCommit(
	lease: WorktreeLease,
	sessionId: string,
	profileDir: string,
): Promise<string | null> {
	const tempIndex = join(
		profileDir,
		`.aurora-recovery-index-${randomBytes(8).toString("hex")}`,
	);
	const env = {
		GIT_INDEX_FILE: tempIndex,
		GIT_AUTHOR_NAME: "Aurora",
		GIT_AUTHOR_EMAIL: "aurora@localhost",
		GIT_COMMITTER_NAME: "Aurora",
		GIT_COMMITTER_EMAIL: "aurora@localhost",
	};
	try {
		const readTree = await gitRunAsync(["read-tree", "HEAD"], {
			gitDir: lease.gitDir,
			workTree: lease.path,
			timeoutMs: 10_000,
			maxBytes: 1024 * 1024,
			env,
		});
		if (readTree.exitCode !== 0 || readTree.timedOut) return null;
		const status = await gitRunAsync(
			["status", "--porcelain=v1", "-z", "--untracked-files=all"],
			{
				gitDir: lease.gitDir,
				workTree: lease.path,
				timeoutMs: 5000,
				maxBytes: 2 * 1024 * 1024,
			},
		);
		if (status.exitCode !== 0 || status.timedOut || status.truncated) return null;
		const statusPaths = parsePorcelainStatus(status.stdout);
		const safePaths = statusPaths.filter((path) => !isSensitivePath(path));
		if (safePaths.length > 0) {
			const add = await gitRunAsync(["add", "-A", "--", ...safePaths], {
				gitDir: lease.gitDir,
				workTree: lease.path,
				timeoutMs: 30_000,
				maxBytes: 1024 * 1024,
				env,
			});
			if (add.exitCode !== 0 || add.timedOut) return null;
		}
		const tracked = await gitRunAsync(["ls-files", "-z"], {
			gitDir: lease.gitDir,
			workTree: lease.path,
			timeoutMs: 5000,
			maxBytes: 2 * 1024 * 1024,
		});
		if (tracked.exitCode !== 0 || tracked.timedOut) return null;
		const trackedSensitive = tracked.stdout
			.split("\0")
			.filter((path) => path !== "" && isSensitivePath(path));
		const untrackedSensitive = statusPaths.filter((path) => isSensitivePath(path));
		const removePaths = [...new Set([...trackedSensitive, ...untrackedSensitive])];
		if (removePaths.length > 0) {
			const remove = await gitRunAsync(
				["rm", "--cached", "-q", "--ignore-unmatch", "--", ...removePaths],
				{
					gitDir: lease.gitDir,
					workTree: lease.path,
					timeoutMs: 10_000,
					maxBytes: 1024 * 1024,
					env,
				},
			);
			if (remove.exitCode !== 0 || remove.timedOut) return null;
		}
		const writeTree = await gitRunAsync(["write-tree"], {
			gitDir: lease.gitDir,
			workTree: lease.path,
			timeoutMs: 10_000,
			maxBytes: 4096,
			env,
		});
		if (writeTree.exitCode !== 0 || writeTree.timedOut) return null;
		const tree = writeTree.stdout.trim();
		if (tree === "") return null;
		const commit = await gitRunAsync(
			["commit-tree", tree, "-p", "HEAD", "-m", `aurora recovery ${sessionId}`],
			{
				gitDir: lease.gitDir,
				workTree: lease.path,
				timeoutMs: 10_000,
				maxBytes: 4096,
				env,
			},
		);
		if (commit.exitCode !== 0 || commit.timedOut) return null;
		const sha = commit.stdout.trim();
		if (sha === "") return null;
		return await createOnlyRef(lease.commonDir, `refs/aurora/discarded/${sessionId}`, sha);
	} finally {
		try {
			if (existsSync(tempIndex)) unlinkSync(tempIndex);
		} catch {
			// Best-effort cleanup of the temporary index.
		}
	}
}

function assertPermitFor(permit: EffectPermit, action: string): void {
	assertEffectPermitOpen(permit);
	if (permit.action !== action) {
		throw new AppError(
			"permit_mismatch",
			"The permit action does not match the worktree pool.",
			403,
		);
	}
}

function sharedCwdFor(path: string, sessionId: string, input: ReconcileInput): boolean {
	return (input.liveCwds ?? []).some(
		(entry) =>
			entry.sessionId !== sessionId &&
			(entry.cwd === path || entry.cwd.startsWith(`${path}/`)),
	);
}

function gitEmptyConfirmGuard(
	lease: WorktreeLease,
	inspection: IgnoredInspection,
	changedCount: number,
): boolean {
	if (lease.provider !== "git" || changedCount !== 0) return false;
	return (
		inspection.entries.length > 0 ||
		inspection.ignoredPaths.length > 0 ||
		inspection.disposableDirs.length > 0
	);
}

async function releaseCore(options: ReleaseOptions): Promise<ReleaseOutcome> {
	const env = options.env ?? process.env;
	if (options.sharedCwd) {
		return { kind: "preserved", reason: "shared_cwd" };
	}
	const common = await inspectLeaseCommon(options, env);
	if (common.kind === "external_return") {
		return { kind: "released", reason: "external_return" };
	}
	if (common.kind === "in_use") return { kind: "preserved", reason: "in_use" };
	if (common.kind === "error") return { kind: "preserved", reason: common.reason };
	if (common.dirty) return { kind: "preserved", reason: "dirty" };
	if (common.unlanded > 0) return { kind: "preserved", reason: "unlanded" };
	const lease = options.lease;
	const comparison = compareManifest(lease.ignoredManifest, common.inspection.entries);
	const nested = common.inspection.nestedRepositories;
	if (options.discardIgnored === true) {
		if (common.inspection.overflow) {
			return { kind: "preserved", reason: "ignored_files" };
		}
		if (comparison.changed.length > MAX_CONFIRM_DISCARD_IGNORED) {
			return { kind: "too_many_ignored", count: comparison.changed.length };
		}
		if (gitEmptyConfirmGuard(lease, common.inspection, comparison.changed.length)) {
			return { kind: "preserved", reason: "ignored_files" };
		}
		const body = confirmIgnoredBody(common.inspection, comparison.changed, common.head);
		if (options.confirmDigest === undefined) {
			return { kind: "confirm_required", body };
		}
		if (options.confirmDigest !== body.digest) {
			return { kind: "state_changed", body };
		}
		if (nested.length > 0) {
			return { kind: "nested_repository", paths: nested };
		}
		const stable = await verifyStableBeforeDestructive(lease, options, {
			head: common.head,
			statusBytes: common.inspection.statusBytes,
			entries: common.inspection.entries,
			nested,
			disposableDirs: common.inspection.disposableDirs,
		});
		if (!stable) return { kind: "preserved", reason: "changed_during_release" };
		const ref = await createOnlyRef(
			lease.commonDir,
			`refs/aurora/released/${options.sessionId}`,
			common.head,
		);
		if (ref === null) return { kind: "preserved", reason: "release_ref_failed" };
		const disposableClean =
			options.settings.disposablePolicy === "clean" ? common.inspection.disposableDirs : [];
		const confirmedClean = body.nonDisposable.map((entry) => entry.path);
		return await finishRelease(options, env, {
			head: common.head,
			disposableClean,
			confirmedClean,
			discard: false,
			recoveryRef: null,
		});
	}
	if (common.inspection.overflow || comparison.overflow || comparison.manifestOverflow) {
		return { kind: "preserved", reason: "ignored_files" };
	}
	if (comparison.changed.length > 0) {
		return { kind: "preserved", reason: "ignored_files" };
	}
	if (nested.length > 0) {
		return { kind: "preserved", reason: "ignored_files" };
	}
	const stable = await verifyStableBeforeDestructive(lease, options, {
		head: common.head,
		statusBytes: common.inspection.statusBytes,
		entries: common.inspection.entries,
		nested,
		disposableDirs: common.inspection.disposableDirs,
	});
	if (!stable) return { kind: "preserved", reason: "changed_during_release" };
	const ref = await createOnlyRef(
		lease.commonDir,
		`refs/aurora/released/${options.sessionId}`,
		common.head,
	);
	if (ref === null) return { kind: "preserved", reason: "release_ref_failed" };
	const disposableClean =
		options.settings.disposablePolicy === "clean" ? common.inspection.disposableDirs : [];
	return await finishRelease(options, env, {
		head: common.head,
		disposableClean,
		confirmedClean: [],
		discard: false,
		recoveryRef: null,
	});
}

export function createWorktreePool(): WorktreePool {
	const projectLocks = new Map<string, Promise<void>>();
	async function withProjectLock<T>(projectId: string, run: () => Promise<T>): Promise<T> {
		const previous = projectLocks.get(projectId) ?? Promise.resolve();
		let release!: () => void;
		const gate = new Promise<void>((resolveGate) => {
			release = resolveGate;
		});
		const tail = previous.then(() => gate);
		projectLocks.set(projectId, tail);
		await previous;
		try {
			return await run();
		} finally {
			release();
			if (projectLocks.get(projectId) === tail) {
				projectLocks.delete(projectId);
			}
		}
	}
	return {
		async acquire(permit, input) {
			assertPermitFor(permit, "worktree.acquire");
			return await withProjectLock(input.projectId, async () => {
				const env = input.env ?? process.env;
				const fob = await resolveFob(env);
				if (fob !== null) {
					return await acquireFob(fob, input, env);
				}
				return await acquireGit(input, env);
			});
		},

		async probe(lease) {
			return await probeLease(lease);
		},

		async inspectRelease(options) {
			const env = options.env ?? process.env;
			if (options.sharedCwd) return { kind: "preserved", reason: "shared_cwd" };
			const common = await inspectLeaseCommon(options, env);
			if (common.kind === "external_return") {
				return { kind: "released", reason: "external_return" };
			}
			if (common.kind === "in_use") return { kind: "preserved", reason: "in_use" };
			if (common.kind === "error") return { kind: "preserved", reason: common.reason };
			if (common.dirty) return { kind: "preserved", reason: "dirty" };
			if (common.unlanded > 0) return { kind: "preserved", reason: "unlanded" };
			const lease = options.lease;
			const comparison = compareManifest(lease.ignoredManifest, common.inspection.entries);
			const nested = common.inspection.nestedRepositories;
			if (options.discardIgnored === true) {
				if (common.inspection.overflow) {
					return { kind: "preserved", reason: "ignored_files" };
				}
				if (comparison.changed.length > MAX_CONFIRM_DISCARD_IGNORED) {
					return { kind: "too_many_ignored", count: comparison.changed.length };
				}
				if (gitEmptyConfirmGuard(lease, common.inspection, comparison.changed.length)) {
					return { kind: "preserved", reason: "ignored_files" };
				}
				const body = confirmIgnoredBody(common.inspection, comparison.changed, common.head);
				if (options.confirmDigest === undefined) {
					return { kind: "confirm_required", body };
				}
				if (options.confirmDigest !== body.digest) {
					return { kind: "state_changed", body };
				}
				if (nested.length > 0) {
					return { kind: "nested_repository", paths: nested };
				}
				return { kind: "ready" };
			}
			if (common.inspection.overflow || comparison.overflow || comparison.manifestOverflow) {
				return { kind: "preserved", reason: "ignored_files" };
			}
			if (comparison.changed.length > 0 || nested.length > 0) {
				return { kind: "preserved", reason: "ignored_files" };
			}
			return { kind: "ready" };
		},

		async inspectDiscard(options) {
			const env = options.env ?? process.env;
			if (options.confirmPath !== options.lease.path) {
				return { kind: "confirm_mismatch" };
			}
			if (options.sharedCwd) return { kind: "worktree_in_use" };
			const common = await inspectLeaseCommon(options, env);
			if (common.kind === "external_return") {
				return { kind: "released", reason: "external_return" };
			}
			if (common.kind === "in_use") return { kind: "worktree_in_use" };
			if (common.kind === "error") {
				return { kind: "discard_failed", reason: common.reason };
			}
			if (common.inspection.overflow) {
				return { kind: "preserved", reason: "ignored_files" };
			}
			const body = buildDiscardBody({
				inspection: common.inspection,
				head: common.head,
				unlandedCommits: common.unlanded,
			});
			if (common.inspection.nestedRepositories.length > 0) {
				return { kind: "nested_repository", paths: common.inspection.nestedRepositories };
			}
			if (options.confirmDigest === undefined) {
				return { kind: "confirm_required", body };
			}
			if (options.confirmDigest !== body.digest) {
				return { kind: "state_changed", body };
			}
			return { kind: "ready" };
		},

		async release(permit, options) {
			assertPermitFor(permit, "worktree.release");
			return await releaseCore(options);
		},

		async discard(permit, options) {
			assertPermitFor(permit, "worktree.discard");
			const env = options.env ?? process.env;
			if (options.confirmPath !== options.lease.path) {
				return { kind: "confirm_mismatch" };
			}
			if (options.sharedCwd) return { kind: "worktree_in_use" };
			const common = await inspectLeaseCommon(options, env);
			if (common.kind === "external_return") {
				return { kind: "released", reason: "external_return" };
			}
			if (common.kind === "in_use") return { kind: "worktree_in_use" };
			if (common.kind === "error") {
				return { kind: "discard_failed", reason: common.reason };
			}
			if (common.inspection.overflow) {
				return { kind: "preserved", reason: "ignored_files" };
			}
			const body = buildDiscardBody({
				inspection: common.inspection,
				head: common.head,
				unlandedCommits: common.unlanded,
			});
			if (common.inspection.nestedRepositories.length > 0) {
				return { kind: "nested_repository", paths: common.inspection.nestedRepositories };
			}
			if (options.confirmDigest === undefined) {
				return { kind: "confirm_required", body };
			}
			if (options.confirmDigest !== body.digest) {
				return { kind: "state_changed", body };
			}
			const stable = await verifyStableBeforeDestructive(
				options.lease,
				options,
				{
					head: common.head,
					statusBytes: common.inspection.statusBytes,
					entries: common.inspection.entries,
					nested: common.inspection.nestedRepositories,
					disposableDirs: common.inspection.disposableDirs,
				},
			);
			if (!stable) {
				return { kind: "state_changed", body };
			}
			const recoveryRef = await runRecoveryCommit(
				options.lease,
				options.sessionId,
				options.profileDir,
			);
			if (recoveryRef === null) {
				return { kind: "discard_failed", reason: "recovery_commit_failed" };
			}
			const ignoredPaths = [...new Set(common.inspection.ignoredPaths)];
			const outcome = await finishRelease(options, env, {
				head: common.head,
				disposableClean: [],
				confirmedClean: ignoredPaths,
				discard: true,
				recoveryRef,
			});
			if (outcome.kind === "released") {
				return { ...outcome, reason: "discarded", recoveryRef };
			}
			return outcome;
		},

		async reconcile(permit, input) {
			assertPermitFor(permit, "worktree.reconcile");
			return await withProjectLock(input.projectId, async () => {
				const env = input.env ?? process.env;
				const nowMs = input.now?.() ?? Date.now();
				const orphans: OrphanLease[] = [];
				const liveLeaseSet = new Set(input.liveLeaseIds);
				const livePathSet = new Set(
					input.livePaths.map((item) => `${item.path}\0${item.holder}`),
				);
				const handled = new Set<string>();
				const closedLeaseIds = new Set(input.closedLeases.map((lease) => lease.leaseId));
				const closedHolderPaths = new Set(
					input.closedLeases.map((lease) => `${lease.path}\0${lease.leaseHolder}`),
				);
				const fob = await resolveFob(env);
				if (fob !== null) {
					const { entries } = await fobStatusEntries(fob, input.projectRoot, env);
					if (entries !== null) {
						for (const entry of entries) {
							const holder = entry.lease_holder;
							const path = entry.path;
							const leaseId = entry.lease_id;
							if (
								typeof holder !== "string" ||
								typeof path !== "string" ||
								typeof leaseId !== "string" ||
								!holder.startsWith(`aurora:${input.profileTag}:`) ||
								liveLeaseSet.has(leaseId) ||
								closedLeaseIds.has(leaseId)
							) {
								continue;
							}
							const leasedAt =
								typeof entry.leased_at === "string" ? Date.parse(entry.leased_at) : NaN;
							if (!Number.isFinite(leasedAt) || nowMs - leasedAt < RECONCILE_AGE_MS) {
								continue;
							}
							const sessionId = holder.split(":").slice(2).join(":") || "orphan";
							let stats: ReturnType<typeof statSync>;
							try {
								stats = statSync(path, { bigint: true });
							} catch {
								continue;
							}
							const gitDir = gitDirPointerOf(path);
							if (gitDir === null) continue;
							const projectGitDir =
								gitDirPointerOf(input.projectRoot) ?? join(input.projectRoot, ".git");
							const lease: WorktreeLease = {
								provider: "fob",
								projectId: input.projectId,
								sessionId,
								path,
								label: `fob#${typeof entry.name === "string" ? entry.name : basename(dirname(path))}`,
								leaseId,
								leaseHolder: holder,
								rootIdentity: rootIdentityOf(stats),
								gitDir,
								commonDir: projectGitDir,
								baseSha: "",
								ignoredManifest: { entries: [] },
							};
							handled.add(`${path}\0${leaseId}`);
							const outcome = await releaseCore({
								projectId: input.projectId,
								sessionId,
								projectRoot: input.projectRoot,
								profileDir: input.profileDir,
								lease,
								settings: input.settings,
								sharedCwd: sharedCwdFor(path, sessionId, input),
								env,
								now: input.now,
							});
							if (outcome.kind !== "released") {
								input.logger?.(`worktree_orphan_preserved: ${path}`);
							}
							orphans.push({
								provider: "fob",
								projectId: input.projectId,
								sessionId,
								path,
								leaseId,
								leaseHolder: holder,
								outcome,
							});
						}
					}
				}
				for (const closed of input.closedLeases) {
					if (livePathSet.has(`${closed.path}\0${closed.leaseHolder}`)) continue;
					if (handled.has(`${closed.path}\0${closed.leaseId}`)) continue;
					const outcome = await releaseCore({
						projectId: input.projectId,
						sessionId: closed.sessionId,
						projectRoot: input.projectRoot,
						profileDir: input.profileDir,
						lease: closed,
						settings: input.settings,
						sharedCwd: sharedCwdFor(closed.path, closed.sessionId, input),
						env,
						now: input.now,
					});
					if (outcome.kind !== "released") {
						input.logger?.(`worktree_orphan_preserved: ${closed.path}`);
					}
					handled.add(`${closed.path}\0${closed.leaseId}`);
					orphans.push({
						provider: "git",
						projectId: input.projectId,
						sessionId: closed.sessionId,
						path: closed.path,
						leaseId: closed.leaseId,
						leaseHolder: closed.leaseHolder,
						outcome,
					});
				}
				const listed = await listGitWorktrees(input.projectRoot);
				if (listed.ok) {
					for (const entry of listed.worktrees) {
						const holder = entry.lockedReason;
						if (holder === null || !holder.startsWith(`aurora:${input.profileTag}:`)) continue;
						if (livePathSet.has(`${entry.path}\0${holder}`)) continue;
						if (closedHolderPaths.has(`${entry.path}\0${holder}`)) continue;
						const sessionId = holder.split(":").slice(2).join(":") || "orphan";
						let stats: ReturnType<typeof statSync>;
						try {
							stats = statSync(entry.path, { bigint: true });
						} catch {
							continue;
						}
						const birthMs = Number(stats.birthtimeNs / 1_000_000n);
						if (
							stats.birthtimeNs <= 0n ||
							!Number.isFinite(birthMs) ||
							nowMs - birthMs < RECONCILE_AGE_MS
						) {
							continue;
						}
						const gitDir = gitDirPointerOf(entry.path);
						if (gitDir === null) continue;
						const leaseId = `wtl_orphan_${sha256Hex(`${entry.path}:${holder}`).slice(0, 16)}`;
						if (handled.has(`${entry.path}\0${leaseId}`)) continue;
						const lease: WorktreeLease = {
							provider: "git",
							projectId: input.projectId,
							sessionId,
							path: entry.path,
							label: "git",
							leaseId,
							leaseHolder: holder,
							rootIdentity: rootIdentityOf(stats),
							gitDir,
							commonDir: gitDirPointerOf(input.projectRoot) ?? join(input.projectRoot, ".git"),
							baseSha: entry.head,
							ignoredManifest: { entries: [] },
						};
						const outcome = await releaseCore({
							projectId: input.projectId,
							sessionId,
							projectRoot: input.projectRoot,
							profileDir: input.profileDir,
							lease,
							settings: input.settings,
							sharedCwd: sharedCwdFor(entry.path, sessionId, input),
							env,
							now: input.now,
						});
						if (outcome.kind !== "released") {
							input.logger?.(`worktree_orphan_preserved: ${entry.path}`);
						}
						orphans.push({
							provider: "git",
							projectId: input.projectId,
							sessionId,
							path: entry.path,
							leaseId,
							leaseHolder: holder,
							outcome,
						});
					}
				}
				return orphans;
			});
		},
	};
}

export function ignoredManifestSensitivePaths(manifest: IgnoredManifest): readonly string[] {
	if ("overflow" in manifest) return [];
	return manifest.entries
		.map((entry) => entry[0])
		.filter((path) => isSensitivePath(path));
}

export function readManifestFromJson(raw: string | null): IgnoredManifest {
	return parseIgnoredManifest(raw);
}

