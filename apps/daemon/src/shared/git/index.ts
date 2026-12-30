import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";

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
	};
	return env;
}

function gitRun(args: readonly string[]): { status: number | null; stdout: string } {
	const result = spawnSync("git", [...args], {
		encoding: "utf8",
		env: sanitizedGitEnv(process.env),
		stdio: ["ignore", "pipe", "ignore"],
	});
	return { status: result.status, stdout: result.stdout ?? "" };
}

function rootIdentityOf(realPath: string): string {
	const stats = statSync(realPath, { bigint: true });
	if (stats.birthtimeNs === 0n) {
		return String(stats.ino);
	}
	return `${stats.ino}:${stats.birthtimeNs}`;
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

	const top = gitRun(["-C", realPath, "rev-parse", "--show-toplevel"]);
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
	const result = gitRun(["check-ref-format", `refs/heads/${name}`]);
	return result.status === 0;
}
