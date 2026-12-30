import { spawn } from "node:child_process";
import { constants as fsConstants, closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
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
	readonly logger?: (line: string) => void;
};

export type ShellRunner = {
	run(permit: EffectPermit, argv: readonly string[], signal?: AbortSignal): Promise<ShellRunResult>;
	terminateAll(graceMs?: number): Promise<void>;
};

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const TRUNCATION_MARKER = "\n[... truncated ...]\n";
const GROUP_POLL_MS = 10;

function rootIdentityOf(stats: { readonly ino: bigint; readonly birthtimeNs: bigint }): string {
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

function verifyRoot(root: {
	readonly rootPath: string;
	readonly rootIdentity: string;
	readonly gitDir?: string | null;
}): void {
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
		if (root.gitDir !== undefined && root.gitDir !== null) {
			try {
				const gitPath = `${root.rootPath}/.git`;
				const info = statSync(gitPath);
				let pointer: string | null = null;
				if (info.isDirectory()) {
					pointer = gitPath;
				} else if (info.isFile()) {
					const text = readFileSync(gitPath, "utf8");
					const match = text.match(/^gitdir:\s*(.+)$/m);
					const target = match?.[1]?.trim() ?? "";
					if (target !== "") {
						pointer = isAbsolute(target) ? resolvePath(target) : resolvePath(root.rootPath, target);
					}
				}
				if (pointer === null || pointer !== root.gitDir) {
					throw new Error("git pointer changed");
				}
			} catch {
				throw new AppError(
					"project_root_changed",
					"The project root is no longer the registered repository.",
					409,
				);
			}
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

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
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

class BoundedStreamBuffer {
	readonly #headLimit: number;
	readonly #tailLimit: number;
	readonly #headChunks: Buffer[] = [];
	readonly #tailChunks: Buffer[] = [];
	#headBytes = 0;
	#tailBytes = 0;
	#totalBytes = 0;
	#bytesSinceGc = 0;

	constructor(limitBytes: number) {
		this.#headLimit = Math.max(1, limitBytes);
		this.#tailLimit = Math.max(1, limitBytes);
	}

	get overLimit(): boolean {
		return this.#totalBytes > this.#headBytes + this.#tailBytes;
	}

	append(chunk: Buffer): void {
		if (chunk.length === 0) {
			return;
		}
		this.#totalBytes += chunk.length;
		let remaining = chunk;
		if (this.#headBytes < this.#headLimit) {
			const take = Math.min(this.#headLimit - this.#headBytes, remaining.length);
			this.#headChunks.push(remaining.subarray(0, take));
			this.#headBytes += take;
			remaining = remaining.subarray(take);
		}
		if (remaining.length === 0) {
			return;
		}
		this.#tailChunks.push(remaining);
		this.#tailBytes += remaining.length;
		while (this.#tailBytes > this.#tailLimit) {
			const excess = this.#tailBytes - this.#tailLimit;
			const first = this.#tailChunks[0];
			if (first === undefined) {
				this.#tailBytes = 0;
				break;
			}
			if (first.length <= excess) {
				this.#tailChunks.shift();
				this.#tailBytes -= first.length;
			} else {
				this.#tailChunks[0] = first.subarray(excess);
				this.#tailBytes -= excess;
			}
		}
		if (this.#totalBytes > this.#headBytes + this.#tailBytes) {
			this.#bytesSinceGc += chunk.length;
			if (this.#bytesSinceGc >= 4 * 1024 * 1024) {
				this.#bytesSinceGc = 0;
				if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
					Bun.gc(false);
				}
			}
		}
	}

	render(redactor: Redactor): string {
		const retained = this.#headBytes + this.#tailBytes;
		if (this.#totalBytes <= retained) {
			const all = Buffer.concat(
				[...this.#headChunks, ...this.#tailChunks],
				retained,
			).toString("utf8");
			return redactor.redact(all);
		}
		const headRaw = Buffer.concat(this.#headChunks, this.#headBytes).toString("utf8");
		const tailRaw = Buffer.concat(this.#tailChunks, this.#tailBytes).toString("utf8");
		const split = redactor.redactSplit(headRaw, tailRaw);
		return `${split.head}${TRUNCATION_MARKER}${split.tail}`;
	}
}

function groupAlive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch {
		// The process group may already be gone.
	}
}

export function createShellRunner(options: ShellRunnerOptions): ShellRunner {
	const redactor = options.redactor ?? createRedactor();
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	const logger = options.logger ?? (() => {});
	const liveGroups = new Set<number>();

	async function terminateAll(graceOverrideMs?: number): Promise<void> {
		const pids = [...liveGroups];
		if (pids.length === 0) {
			return;
		}
		for (const pid of pids) {
			signalGroup(pid, "SIGTERM");
		}
		const graceMs = Math.max(1, graceOverrideMs ?? killGraceMs);
		const graceDeadline = Date.now() + graceMs;
		while (Date.now() < graceDeadline && pids.some((pid) => groupAlive(pid))) {
			await sleep(GROUP_POLL_MS);
		}
		for (const pid of pids) {
			if (groupAlive(pid)) {
				signalGroup(pid, "SIGKILL");
			}
		}
		const killDeadline = Date.now() + 1000;
		while (Date.now() < killDeadline && pids.some((pid) => groupAlive(pid))) {
			for (const pid of pids) {
				if (groupAlive(pid)) {
					signalGroup(pid, "SIGKILL");
				}
			}
			await sleep(GROUP_POLL_MS);
		}
	}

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
			const project = options.resolveProject(permit.projectId, permit.sessionId);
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
			const pid = child.pid;
			if (pid !== undefined) {
				liveGroups.add(pid);
			}
			const stdoutBuffer = new BoundedStreamBuffer(maxOutputBytes);
			const stderrBuffer = new BoundedStreamBuffer(maxOutputBytes);
			let timedOut = false;
			let aborted = false;
			let killTimer: ReturnType<typeof setTimeout> | null = null;
			let sigkillSent = false;

			const scheduleEscalation = (): void => {
				if (killTimer !== null || pid === undefined) {
					return;
				}
				const tick = (): void => {
					if (pid === undefined || !groupAlive(pid)) {
						killTimer = null;
						return;
					}
					if (!sigkillSent) {
						sigkillSent = true;
					}
					signalGroup(pid, "SIGKILL");
					killTimer = setTimeout(tick, GROUP_POLL_MS * 2);
				};
				killTimer = setTimeout(tick, killGraceMs);
			};

			const terminate = (): void => {
				if (pid === undefined) {
					return;
				}
				signalGroup(pid, "SIGTERM");
				scheduleEscalation();
			};

			const waitGroupGone = async (): Promise<void> => {
				if (pid === undefined) {
					return;
				}
				if (!groupAlive(pid)) {
					return;
				}
				terminate();
				const deadline = Date.now() + killGraceMs + 2000;
				while (groupAlive(pid)) {
					if (Date.now() >= deadline) {
						logger(`shell_group_unreaped: process group ${pid} still present after kill deadline`);
						return;
					}
					await sleep(GROUP_POLL_MS);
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
			const throttleTimers: Array<ReturnType<typeof setTimeout>> = [];
			const attachOutput = (
				stream: NodeJS.ReadableStream | null,
				buffer: BoundedStreamBuffer,
			): void => {
				if (stream === null) {
					return;
				}
				let throttleTimer: ReturnType<typeof setTimeout> | null = null;
				stream.on("data", (chunk: Buffer) => {
					buffer.append(chunk);
					if (buffer.overLimit && throttleTimer === null) {
						stream.pause();
						throttleTimer = setTimeout(() => {
							throttleTimer = null;
							stream.resume();
						}, 4);
						throttleTimers.push(throttleTimer);
					}
				});
			};
			attachOutput(child.stdout, stdoutBuffer);
			attachOutput(child.stderr, stderrBuffer);
			let exitCode = 1;
			try {
				exitCode = await new Promise<number>((resolve, reject) => {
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
				// Background descendants must not outlive the call.
				if (pid !== undefined && groupAlive(pid)) {
					terminate();
				}
				await waitGroupGone();
			} finally {
				clearTimeout(timeoutTimer);
				if (pid !== undefined) {
					await waitGroupGone();
				}
				if (killTimer !== null) {
					clearTimeout(killTimer);
					killTimer = null;
				}
				for (const timer of throttleTimers) {
					clearTimeout(timer);
				}
				if (pid !== undefined) {
					liveGroups.delete(pid);
				}
				signal?.removeEventListener("abort", onAbort);
			}
			const rawStdout = stdoutBuffer.render(redactor);
			const rawStderr = stderrBuffer.render(redactor);
			const capped = capOutput(rawStdout, rawStderr, maxOutputBytes);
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
		terminateAll,
	};
}
