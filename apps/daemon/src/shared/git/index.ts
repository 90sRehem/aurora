import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type GitRootFailureReason =
	| "not_absolute"
	| "not_found"
	| "not_a_directory"
	| "not_a_git_repository"
	| "not_repository_root";

export type GitRootValidation =
	| {
			readonly ok: true;
			readonly realPath: string;
			readonly rootIdentity: string;
	  }
	| {
			readonly ok: false;
			readonly reason: GitRootFailureReason;
	  };

export const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type GitRunOptions = {
	readonly gitDir?: string;
	readonly workTree?: string;
	readonly timeoutMs?: number;
	readonly maxBytes?: number;
	readonly cwd?: string;
	readonly ownerExcludes?: string | null;
	readonly env?: Record<string, string | undefined>;
};

export type GitRunResult = {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	readonly timedOut: boolean;
};

const DEFAULT_GIT_TIMEOUT_MS = 10000;
const DEFAULT_GIT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_STDERR_MAX_BYTES = 64 * 1024;

let ownerExcludesResolved = false;
let ownerExcludesPath: string | null = null;

export function sanitizedGitEnv(
	baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const env: Record<string, string> = {
		PATH: baseEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: baseEnv.HOME ?? homedir(),
		LC_ALL: "C",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
		GIT_ATTR_SOURCE: EMPTY_TREE_SHA,
	};
	return env;
}

function isAllowedOwnerExcludes(path: string, profileDir: string | null): boolean {
	try {
		const stats = lstatSync(path);
		if (!stats.isFile()) return false;
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (uid >= 0 && stats.uid !== uid) return false;
		const real = realpathSync(path);
		if (profileDir !== null) {
			const realProfile = realpathSync(profileDir);
			if (real === realProfile || real.startsWith(`${realProfile}/`)) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

export function resolveOwnerExcludes(
	env: Record<string, string | undefined> = process.env,
	profileDir: string | null = null,
): string | null {
	const home = env.HOME ?? homedir();
	const ownerEnv: Record<string, string> = {
		PATH: env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		HOME: home,
		LC_ALL: "C",
		GIT_TERMINAL_PROMPT: "0",
	};
	if (env.XDG_CONFIG_HOME !== undefined) ownerEnv.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
	const result = spawnSync("git", ["config", "--global", "--get", "core.excludesFile"], {
		encoding: "utf8",
		env: ownerEnv,
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 1000,
	});
	if (result.status !== 0) return null;
	const raw = (result.stdout ?? "").trim();
	if (raw === "") return null;
	let expanded = raw;
	if (raw === "~") expanded = home;
	else if (raw.startsWith("~/")) expanded = join(home, raw.slice(2));
	if (!isAbsolute(expanded)) return null;
	if (!isAllowedOwnerExcludes(expanded, profileDir)) return null;
	return expanded;
}

export function initializeGitHardening(options: {
	readonly env?: Record<string, string | undefined>;
	readonly profileDir?: string | null;
} = {}): void {
	ownerExcludesResolved = true;
	ownerExcludesPath = resolveOwnerExcludes(
		options.env ?? process.env,
		options.profileDir ?? null,
	);
}

export function resetGitHardeningForTests(): void {
	ownerExcludesResolved = false;
	ownerExcludesPath = null;
}

export function setOwnerExcludesForTests(path: string | null): void {
	ownerExcludesResolved = true;
	ownerExcludesPath = path;
}

function currentOwnerExcludes(): string | null {
	if (!ownerExcludesResolved) {
		ownerExcludesResolved = true;
		const dataDir = process.env.AURORA_DATA_DIR;
		ownerExcludesPath = resolveOwnerExcludes(process.env, dataDir ?? null);
	}
	return ownerExcludesPath;
}

export function hardenedGitArgs(
	options: {
		readonly gitDir?: string;
		readonly workTree?: string;
		readonly ownerExcludes?: string | null;
	} = {},
): string[] {
	const args = [
		"-c",
		"core.fsmonitor=false",
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"core.pager=cat",
		"-c",
		"diff.external=",
		"-c",
		"protocol.ext.allow=never",
		"-c",
		"core.attributesFile=/dev/null",
		"--attr-source",
		EMPTY_TREE_SHA,
	];
	const excludes =
		options.ownerExcludes === undefined ? currentOwnerExcludes() : options.ownerExcludes;
	if (excludes !== null && excludes !== "") {
		args.push("-c", `core.excludesFile=${excludes}`);
	}
	if (options.gitDir !== undefined) {
		args.push("--git-dir", options.gitDir);
	}
	if (options.workTree !== undefined) {
		args.push("--work-tree", options.workTree);
	}
	return args;
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined) return;
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// The process is already gone.
		}
	}
}

export function gitRunAsync(
	args: readonly string[],
	options: GitRunOptions = {},
): Promise<GitRunResult> {
	const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? DEFAULT_GIT_MAX_BYTES;
	return new Promise<GitRunResult>((resolvePromise) => {
		const child = spawn(
			"git",
			[
				...hardenedGitArgs({
					gitDir: options.gitDir,
					workTree: options.workTree,
					ownerExcludes: options.ownerExcludes,
				}),
				...args,
			],
			{
				cwd: options.cwd ?? "/",
				env: { ...sanitizedGitEnv(process.env), ...options.env },
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let truncated = false;
		let timedOut = false;
		let settled = false;
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup(child.pid, "SIGKILL");
		}, timeoutMs);
		timer.unref?.();
		child.stdout?.on("data", (chunk: Buffer) => {
			const remaining = maxBytes - stdoutBytes;
			if (remaining <= 0) {
				truncated = true;
				killGroup(child.pid, "SIGKILL");
				return;
			}
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			if (slice.length < chunk.length) {
				truncated = true;
				killGroup(child.pid, "SIGKILL");
			}
			stdoutBytes += slice.length;
			stdoutChunks.push(slice);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			const remaining = DEFAULT_STDERR_MAX_BYTES - stderrBytes;
			if (remaining <= 0) return;
			const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			stderrBytes += slice.length;
			stderrChunks.push(slice);
		});
		const finish = (exitCode: number | null, extraStderr?: string): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const stderr = Buffer.concat(stderrChunks).toString("utf8");
			resolvePromise({
				exitCode,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: extraStderr === undefined ? stderr : `${stderr}${extraStderr}`,
				truncated,
				timedOut,
			});
		};
		child.once("error", (error) => {
			finish(127, error.message);
		});
		child.once("close", (code) => {
			finish(code);
		});
	});
}

function gitRunSync(
	args: readonly string[],
	options: GitRunOptions = {},
): { readonly status: number | null; readonly stdout: string } {
	const result = spawnSync(
		"git",
		[
			...hardenedGitArgs({
				gitDir: options.gitDir,
				workTree: options.workTree,
				ownerExcludes: options.ownerExcludes,
			}),
			...args,
		],
		{
			encoding: "utf8",
			env: sanitizedGitEnv(process.env),
			cwd: "/",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: options.timeoutMs ?? 5000,
			maxBuffer: options.maxBytes ?? 1024 * 1024,
			killSignal: "SIGKILL",
		},
	);
	return { status: result.status, stdout: result.stdout ?? "" };
}

function rootIdentityOf(realPath: string): string {
	const stats = statSync(realPath, { bigint: true });
	if (stats.birthtimeNs === 0n) {
		return String(stats.ino);
	}
	return `${stats.ino}:${stats.birthtimeNs}`;
}

function gitDirOfRoot(realPath: string): string | null {
	const gitPath = join(realPath, ".git");
	let stats;
	try {
		stats = statSync(gitPath);
	} catch {
		return null;
	}
	if (stats.isDirectory()) {
		return gitPath;
	}
	if (!stats.isFile()) {
		return null;
	}
	let text: string;
	try {
		text = readFileSync(gitPath, "utf8");
	} catch {
		return null;
	}
	const match = text.match(/^gitdir:\s*(.+)$/m);
	const target = match?.[1]?.trim() ?? "";
	if (target === "") return null;
	return isAbsolute(target) ? resolve(target) : resolve(realPath, target);
}

export function validateGitRoot(rootPath: string): GitRootValidation {
	if (!isAbsolute(rootPath)) {
		return { ok: false, reason: "not_absolute" };
	}
	let stats;
	try {
		stats = statSync(rootPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, reason: "not_found" };
		}
		return { ok: false, reason: "not_found" };
	}
	if (!stats.isDirectory()) {
		return { ok: false, reason: "not_a_directory" };
	}

	let realPath: string;
	try {
		realPath = realpathSync(rootPath);
	} catch {
		return { ok: false, reason: "not_found" };
	}

	const gitDir = gitDirOfRoot(realPath);
	if (gitDir === null) {
		const discovered = gitRunSync(["-C", realPath, "rev-parse", "--show-toplevel"]);
		if (
			discovered.status === 0 &&
			discovered.stdout.trim() !== ""
		) {
			return { ok: false, reason: "not_repository_root" };
		}
		return { ok: false, reason: "not_a_git_repository" };
	}
	const top = gitRunSync(["rev-parse", "--show-toplevel"], {
		gitDir,
		workTree: realPath,
	});
	if (top.status !== 0) {
		return { ok: false, reason: "not_a_git_repository" };
	}
	const reported = top.stdout.trim();
	if (reported === "") {
		return { ok: false, reason: "not_a_git_repository" };
	}
	let reportedReal: string;
	try {
		reportedReal = realpathSync(reported);
	} catch {
		return { ok: false, reason: "not_a_git_repository" };
	}
	if (reportedReal !== realPath) {
		return { ok: false, reason: "not_repository_root" };
	}

	return {
		ok: true,
		realPath,
		rootIdentity: rootIdentityOf(realPath),
	};
}

export function isValidBranchName(name: string): boolean {
	if (name === "" || name.startsWith("-") || name.includes("@{")) {
		return false;
	}
	const result = spawnSync("git", ["check-ref-format", `refs/heads/${name}`], {
		encoding: "utf8",
		env: sanitizedGitEnv(process.env),
		cwd: "/",
		stdio: ["ignore", "ignore", "ignore"],
		timeout: 1000,
	});
	return result.status === 0;
}
