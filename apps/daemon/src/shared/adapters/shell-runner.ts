import { spawn } from "node:child_process";
import { constants as fsConstants, closeSync, fstatSync, openSync } from "node:fs";
import {
	claimEffectPermit,
	EffectIndeterminate,
	shellTarget,
	type EffectPermit,
} from "../effect-context";
import { AppError } from "../errors";
import { createRedactor, type Redactor } from "../redaction";
import type { ProjectRootResolver } from "./index";

export type ShellRunResult = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
};

export type ShellRunnerOptions = {
	readonly resolveProject: ProjectRootResolver;
	readonly redactor?: Redactor;
	readonly timeoutMs?: number;
	readonly killGraceMs?: number;
	readonly maxOutputBytes?: number;
};

export type ShellRunner = {
	run(permit: EffectPermit, argv: readonly string[], signal?: AbortSignal): Promise<ShellRunResult>;
};

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const TRUNCATION_MARKER = "\n[... truncated ...]\n";

function rootIdentityOf(stats: { readonly ino: bigint; readonly birthtimeNs: bigint }): string {
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

function verifyRoot(root: { readonly rootPath: string; readonly rootIdentity: string }): void {
	let fd: number;
	try {
		fd = openSync(
			root.rootPath,
			fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW,
		);
	} catch {
		throw new AppError(
			"project_root_changed",
			"The project root is no longer the registered repository.",
			409,
		);
	}
	try {
		const stats = fstatSync(fd, { bigint: true });
		if (rootIdentityOf(stats) !== root.rootIdentity) {
			throw new AppError(
				"project_root_changed",
				"The project root is no longer the registered repository.",
				409,
			);
		}
	} finally {
		closeSync(fd);
	}
}

function sanitizedEnv(): Record<string, string> {
	const env: Record<string, string> = { TERM: "dumb" };
	for (const name of ["PATH", "HOME", "LANG"]) {
		const value = process.env[name];
		if (value !== undefined) {
			env[name] = value;
		}
	}
	return env;
}

function capHeadTail(text: string, maxBytes: number): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) {
		return text;
	}
	const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, "utf8");
	const budget = Math.max(0, maxBytes - markerBytes);
	const headBudget = Math.floor(budget / 2);
	const tailBudget = budget - headBudget;
	let headEnd = 0;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= headBudget) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	headEnd = low;
	let tailStart = text.length;
	low = headEnd;
	high = text.length;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (Buffer.byteLength(text.slice(mid), "utf8") <= tailBudget) {
			high = mid;
		} else {
			low = mid + 1;
		}
	}
	tailStart = low;
	return `${text.slice(0, headEnd)}${TRUNCATION_MARKER}${text.slice(tailStart)}`;
}

function capOutput(
	stdout: string,
	stderr: string,
	maxBytes: number,
): { stdout: string; stderr: string } {
	const stdoutBytes = Buffer.byteLength(stdout, "utf8");
	const stderrBytes = Buffer.byteLength(stderr, "utf8");
	if (stdoutBytes + stderrBytes <= maxBytes) {
		return { stdout, stderr };
	}
	if (stderrBytes <= Math.floor(maxBytes / 2)) {
		const remaining = Math.max(0, maxBytes - stderrBytes);
		return { stdout: capHeadTail(stdout, remaining), stderr };
	}
	const half = Math.floor(maxBytes / 2);
	const cappedStderr = capHeadTail(stderr, half);
	const remaining = Math.max(0, maxBytes - Buffer.byteLength(cappedStderr, "utf8"));
	return {
		stdout: capHeadTail(stdout, remaining),
		stderr: cappedStderr,
	};
}

export function createShellRunner(options: ShellRunnerOptions): ShellRunner {
	const redactor = options.redactor ?? createRedactor();
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	return {
		async run(permit, argv, signal) {
			claimEffectPermit(permit);
			if (permit.action !== "shell.exec") {
				throw new AppError(
					"permit_mismatch",
					"The permit action does not match the shell runner.",
					403,
				);
			}
			if (permit.canonicalTarget !== shellTarget(permit.projectId, argv)) {
				throw new AppError(
					"permit_mismatch",
					"The permit target does not match this shell command.",
					403,
				);
			}
			if (signal?.aborted === true) {
				throw new AppError("aborted", "The shell command was aborted.", 409);
			}
			const project = options.resolveProject(permit.projectId);
			if (project === null) {
				throw new AppError(
					"permit_mismatch",
					"The permit has no matching project root.",
					403,
				);
			}
			verifyRoot(project);
			const wrapped = permit.isolation.wrap(argv);
			const command = wrapped[0];
			if (command === undefined || command === "") {
				throw new AppError("invalid_request", "The shell command is empty.", 400);
			}
			const args = wrapped.slice(1);
			const child = spawn(command, args, {
				cwd: project.rootPath,
				env: sanitizedEnv(),
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let timedOut = false;
			let aborted = false;
			let killTimer: ReturnType<typeof setTimeout> | null = null;
			const killGroup = (sig: NodeJS.Signals): void => {
				const pid = child.pid;
				if (pid === undefined) {
					return;
				}
				try {
					process.kill(-pid, sig);
				} catch {
					try {
						child.kill(sig);
					} catch {
						// The child may already be gone.
					}
				}
			};
			const terminate = (): void => {
				killGroup("SIGTERM");
				if (killTimer === null) {
					killTimer = setTimeout(() => {
						killGroup("SIGKILL");
					}, killGraceMs);
				}
			};
			const onAbort = (): void => {
				aborted = true;
				terminate();
			};
			if (signal !== undefined) {
				if (signal.aborted) {
					onAbort();
				} else {
					signal.addEventListener("abort", onAbort, { once: true });
				}
			}
			const timeoutTimer = setTimeout(() => {
				timedOut = true;
				terminate();
			}, timeoutMs);
			child.stdout?.on("data", (chunk: Buffer) => {
				stdoutChunks.push(Buffer.from(chunk));
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderrChunks.push(Buffer.from(chunk));
			});
			const exitCode = await new Promise<number>((resolve, reject) => {
				let settled = false;
				const finish = (code: number): void => {
					if (settled) {
						return;
					}
					settled = true;
					resolve(code);
				};
				child.once("error", (error) => {
					if (!settled) {
						settled = true;
						reject(error);
					}
				});
				child.once("close", (code, sig) => {
					finish(code ?? (sig === null ? 1 : 128));
				});
				child.once("exit", (code, sig) => {
					// Wait briefly for pipes to close; but do not hang on descendants.
					const finalCode = code ?? (sig === null ? 1 : 128);
					const drainTimer = setTimeout(() => {
						child.stdout?.destroy();
						child.stderr?.destroy();
						finish(finalCode);
					}, killGraceMs);
					child.once("close", () => {
						clearTimeout(drainTimer);
					});
				});
			});
			clearTimeout(timeoutTimer);
			if (killTimer !== null) {
				clearTimeout(killTimer);
			}
			signal?.removeEventListener("abort", onAbort);
			const rawStdout = Buffer.concat(stdoutChunks).toString("utf8");
			const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
			const redactedStdout = redactor.redact(rawStdout);
			const redactedStderr = redactor.redact(rawStderr);
			const capped = capOutput(redactedStdout, redactedStderr, maxOutputBytes);
			if (timedOut) {
				throw new EffectIndeterminate("shell_timeout");
			}
			if (aborted) {
				throw new AppError("aborted", "The shell command was aborted.", 409);
			}
			return {
				exitCode,
				stdout: capped.stdout,
				stderr: capped.stderr,
				timedOut: false,
			};
		},
	};
}
