import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	fsyncSync,
	openSync,
	readFileSync,
	readdirSync,
	statSync,
	writeSync,
} from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import {
	assertEffectPermitOpen,
	shellTarget,
	workspaceTarget,
	type EffectPermit,
} from "../effect-context";
import { AppError } from "../errors";

export type ProjectRoot = {
	readonly rootPath: string;
	readonly rootIdentity: string;
	readonly gitDir?: string | null;
	readonly commonDir?: string | null;
	readonly worktree?: {
		readonly provider: string;
		readonly leaseId: string;
		readonly leaseHolder: string;
	} | null;
};

export type ProjectRootResolver = (
	projectId: string | null,
	sessionId?: string | null,
) => ProjectRoot | null;

export type WorkspaceFsOptions = {
	readonly resolveProject: ProjectRootResolver;
	readonly getDisposableBlocked?: () => readonly string[];
	readonly disableOpenAt2?: boolean;
	readonly logger?: (line: string) => void;
	readonly syscalls?: {
		readonly openBeneath?: (
			dirfd: number,
			relPath: string,
			flags: number,
			mode: number,
		) => { readonly fd: number; readonly errno: number };
		readonly writeSync?: (
			fd: number,
			buffer: Uint8Array,
			offset: number,
			length: number,
		) => number;
		readonly renameat?: (
			oldDirfd: number,
			oldName: string,
			newDirfd: number,
			newName: string,
		) => number;
		readonly fsyncSync?: (fd: number) => void;
	};
};

export type WorkspaceReadResult = {
	readonly content: string;
	readonly revision: string;
};

export type WorkspaceWriteResult = {
	readonly path: string;
	readonly bytes: number;
	readonly revision?: string;
};

export type WorkspaceReplaceOptions = {
	readonly expectedRevision?: string;
};

export type WorkspaceFs = {
	read(permit: EffectPermit, relPath: string): WorkspaceReadResult;
	write(
		permit: EffectPermit,
		relPath: string,
		content: string,
		options?: WorkspaceReplaceOptions,
	): WorkspaceWriteResult;
	replace(
		permit: EffectPermit,
		relPath: string,
		content: string,
		options?: WorkspaceReplaceOptions,
	): WorkspaceWriteResult;
};

const MAX_WORKSPACE_TARGET_BYTES = 16 * 1024 * 1024;
const STALE_TEMP_AGE_MS = 60 * 1000;
const SYS_OPENAT2_X64 = 437n;
const RESOLVE_NO_XDEV = 0x01n;
const RESOLVE_NO_MAGICLINKS = 0x02n;
const RESOLVE_NO_SYMLINKS = 0x04n;
const RESOLVE_BENEATH = 0x08n;

const AT_RESOLVE =
	RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV;
const O_CLOEXEC = 0x80000;

function loadLibc() {
	return dlopen("libc.so.6", {
		syscall: {
			args: [FFIType.i64, FFIType.i32, FFIType.cstring, FFIType.ptr, FFIType.u64],
			returns: FFIType.i64,
		},
		__errno_location: {
			args: [],
			returns: FFIType.ptr,
		},
		renameat: {
			args: [FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring],
			returns: FFIType.i32,
		},
		unlinkat: {
			args: [FFIType.i32, FFIType.cstring, FFIType.i32],
			returns: FFIType.i32,
		},
	});
}

type LibcHandle = ReturnType<typeof loadLibc>;

let libcState: { readonly kind: "unknown" } | { readonly kind: "ok"; readonly libc: LibcHandle } | { readonly kind: "unavailable" } = {
	kind: "unknown",
};

function openAt2Available(options: WorkspaceFsOptions): boolean {
	if (options.disableOpenAt2 === true) {
		return false;
	}
	if (process.platform !== "linux" || process.arch !== "x64") {
		return false;
	}
	if (libcState.kind === "unknown") {
		try {
			const libc = loadLibc();
			if (
				typeof libc.symbols.syscall === "function" &&
				typeof libc.symbols.__errno_location === "function" &&
				typeof libc.symbols.renameat === "function" &&
				typeof libc.symbols.unlinkat === "function"
			) {
				libcState = { kind: "ok", libc };
			} else {
				libcState = { kind: "unavailable" };
			}
		} catch {
			libcState = { kind: "unavailable" };
		}
	}
	return libcState.kind === "ok";
}

function openBeneathRaw(
	libc: LibcHandle,
	dirfd: number,
	relPath: string,
	flags: number,
	mode: number,
	resolveFlags: bigint = AT_RESOLVE,
): { fd: number; errno: number } {
	const how = new BigUint64Array([BigInt(flags), BigInt(mode), resolveFlags]);
	const pathBuffer = Buffer.from(`${relPath}\0`, "utf8");
	const fd = Number(
		libc.symbols.syscall(SYS_OPENAT2_X64, dirfd, pathBuffer, ptr(how), 24n),
	);
	if (fd < 0) {
		const errnoPointer = libc.symbols.__errno_location();
		if (errnoPointer === null) {
			return { fd: -1, errno: 0 };
		}
		const errnoView = new Int32Array(toArrayBuffer(errnoPointer, 0, 4));
		return { fd: -1, errno: errnoView[0] ?? 0 };
	}
	return { fd, errno: 0 };
}

function mapOpenErrno(errno: number): AppError {
	if (errno === 38) {
		return new AppError(
			"workspace_fs_unsupported",
			"This system does not support openat2 constrained opens.",
			501,
		);
	}
	if (errno === 40 || errno === 18 || errno === 13 || errno === 1) {
		return new AppError(
			"path_outside_workspace",
			"The workspace path escapes the registered project.",
			400,
		);
	}
	if (errno === 2) {
		return new AppError("not_found", "The workspace path does not exist.", 404);
	}
	return new AppError("workspace_fs_error", "The workspace operation was refused.", 400);
}

function assertRegularFile(fd: number): void {
	const stats = fstatSync(fd);
	if (!stats.isFile()) {
		throw new AppError(
			"workspace_fs_error",
			"The workspace path is not a regular file.",
			400,
		);
	}
	if (stats.size > MAX_WORKSPACE_TARGET_BYTES) {
		throw new AppError("workspace_fs_error", "The workspace file is too large.", 400);
	}
}

function assertPermitFor(
	permit: EffectPermit,
	action: "repo.read" | "repo.write",
	relPath: string,
): void {
	assertEffectPermitOpen(permit);
	if (permit.action !== action) {
		throw new AppError(
			"permit_mismatch",
			"The permit action does not match this adapter.",
			403,
		);
	}
	if (permit.canonicalTarget !== workspaceTarget(permit.projectId, relPath)) {
		throw new AppError(
			"permit_mismatch",
			"The permit target does not match this adapter path.",
			403,
		);
	}
}

export function validateRelPath(relPath: string): void {
	if (relPath === "" || isAbsolute(relPath) || relPath.includes("\0")) {
		throw new AppError(
			"path_outside_workspace",
			"The workspace path escapes the registered project.",
			400,
		);
	}
	const segments = relPath.split("/");
	if (segments.some((segment) => segment.toLowerCase() === ".git")) {
		throw new AppError("path_denied", "The .git path is denied.", 403);
	}
	if (segments.includes("..") || segments.includes("") || segments.includes(".")) {
		throw new AppError(
			"path_outside_workspace",
			"The workspace path escapes the registered project.",
			400,
		);
	}
}

export const OPEN_PATH_FLAG = 0x200000;
const O_CLOEXEC_FLAG = 0x80000;

export function openProcFdReadOnly(fd: number): number {
	return openSync(
		`/proc/self/fd/${fd}`,
		fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | O_CLOEXEC_FLAG,
	);
}

export function openRootDirectory(path: string): { readonly fd: number; readonly errno: number } {
	try {
		const fd = openSync(
			path,
			fsConstants.O_RDONLY |
				fsConstants.O_DIRECTORY |
				fsConstants.O_NOFOLLOW |
				O_CLOEXEC_FLAG,
		);
		return { fd, errno: 0 };
	} catch (error) {
		const errno =
			typeof error === "object" && error !== null && "errno" in error
				? Number((error as { errno?: unknown }).errno ?? 2)
				: 2;
		return { fd: -1, errno: Number.isFinite(errno) ? errno : 2 };
	}
}

export function openBeneathConstrained(
	rootFd: number,
	relPath: string,
	flags: number,
	mode: number,
	options: { readonly noSymlinks?: boolean; readonly disableOpenAt2?: boolean } = {},
): { readonly fd: number; readonly errno: number } {
	if (options.disableOpenAt2 === true || !openAt2Available({ resolveProject: () => null })) {
		throw new AppError(
			"workspace_fs_unsupported",
			"This system does not support openat2 constrained opens.",
			501,
		);
	}
	if (libcState.kind !== "ok") {
		throw new AppError(
			"workspace_fs_unsupported",
			"This system does not support openat2 constrained opens.",
			501,
		);
	}
	const resolveFlags =
		options.noSymlinks === false
			? RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV
			: AT_RESOLVE;
	return openBeneathRaw(libcState.libc, rootFd, relPath, flags, mode, resolveFlags);
}

function gitPointerOf(rootPath: string): string | null {
	try {
		const gitPath = `${rootPath}/.git`;
		const info = statSync(gitPath);
		if (info.isDirectory()) return gitPath;
		const text = readFileSync(gitPath, "utf8");
		const match = text.match(/^gitdir:\s*(.+)$/m);
		const target = match?.[1]?.trim() ?? "";
		if (target === "") return null;
		return isAbsolute(target) ? resolvePath(target) : resolvePath(rootPath, target);
	} catch {
		return null;
	}
}

function rootIdentityOf(stats: { readonly ino: bigint; readonly birthtimeNs: bigint }): string {
	return stats.birthtimeNs === 0n
		? String(stats.ino)
		: `${stats.ino}:${stats.birthtimeNs}`;
}

function openVerifiedRoot(root: ProjectRoot): number {
	let rootFd: number;
	try {
		rootFd = openSync(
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
		const stats = fstatSync(rootFd, { bigint: true });
		if (rootIdentityOf(stats) !== root.rootIdentity) {
			throw new AppError(
				"project_root_changed",
				"The project root is no longer the registered repository.",
				409,
			);
		}
		if (root.gitDir !== undefined && root.gitDir !== null) {
			const pointer = gitPointerOf(root.rootPath);
			if (pointer === null || pointer !== root.gitDir) {
				throw new AppError(
					"project_root_changed",
					"The project root is no longer the registered repository.",
					409,
				);
			}
		}
		return rootFd;
	} catch (error) {
		closeSync(rootFd);
		throw error;
	}
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

type TargetProbe =
	| { readonly kind: "absent" }
	| {
			readonly kind: "present";
			readonly bytes: Buffer;
			readonly revision: string;
			readonly mode: number;
	  };

function assertRevision(probe: TargetProbe, expectedRevision: string | undefined): void {
	if (expectedRevision === undefined) {
		return;
	}
	const actual = probe.kind === "absent" ? "absent" : probe.revision;
	if (actual !== expectedRevision) {
		throw new AppError(
			"workspace_revision_conflict",
			"The workspace file changed since it was read.",
			409,
		);
	}
}

function unlinkAt(dirfd: number, name: string): void {
	if (libcState.kind !== "ok") {
		return;
	}
	try {
		libcState.libc.symbols.unlinkat(dirfd, Buffer.from(`${name}\0`, "utf8"), 0);
	} catch {
		// Cleanup is best-effort; the original failure is kept.
	}
}

export function createWorkspaceFs(options: WorkspaceFsOptions): WorkspaceFs {
	const syscalls = options.syscalls ?? {};
	const writeBytes =
		syscalls.writeSync ??
		((fd: number, buffer: Uint8Array, offset: number, length: number) =>
			writeSync(fd, buffer, offset, length));
	const fsyncFd = syscalls.fsyncSync ?? ((fd: number) => fsyncSync(fd));

	function openBeneathWith(dirfd: number, relPath: string, flags: number, mode: number) {
		if (!openAt2Available(options) || libcState.kind !== "ok") {
			throw new AppError(
				"workspace_fs_unsupported",
				"This system does not support openat2 constrained opens.",
				501,
			);
		}
		return syscalls.openBeneath !== undefined
			? syscalls.openBeneath(dirfd, relPath, flags, mode)
			: openBeneathRaw(libcState.libc, dirfd, relPath, flags, mode);
	}

	function renameAt(
		oldDirfd: number,
		oldName: string,
		newDirfd: number,
		newName: string,
	): void {
		if (syscalls.renameat !== undefined) {
			const result = syscalls.renameat(oldDirfd, oldName, newDirfd, newName);
			if (result !== 0) {
				throw new AppError(
					"workspace_fs_error",
					"The workspace replacement was refused.",
					400,
				);
			}
			return;
		}
		if (libcState.kind !== "ok") {
			throw new AppError(
				"workspace_fs_unsupported",
				"This system does not support openat2 constrained opens.",
				501,
			);
		}
		const result = libcState.libc.symbols.renameat(
			oldDirfd,
			Buffer.from(`${oldName}\0`, "utf8"),
			newDirfd,
			Buffer.from(`${newName}\0`, "utf8"),
		);
		if (result !== 0) {
			throw new AppError(
				"workspace_fs_error",
				"The workspace replacement was refused.",
				400,
			);
		}
	}

	function probeTarget(parentFd: number, baseName: string): TargetProbe {
		const opened = openBeneathWith(
			parentFd,
			baseName,
			fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | O_CLOEXEC | fsConstants.O_NOFOLLOW,
			0,
		);
		if (opened.fd < 0) {
			if (opened.errno === 2) {
				return { kind: "absent" };
			}
			throw mapOpenErrno(opened.errno);
		}
		try {
			const stats = fstatSync(opened.fd);
			if (!stats.isFile()) {
				throw new AppError(
					"workspace_fs_error",
					"The workspace path is not a regular file.",
					400,
				);
			}
			if (stats.nlink > 1) {
				throw new AppError(
					"workspace_target_hardlinked",
					"The workspace target is hard-linked and cannot be replaced.",
					400,
				);
			}
			if (stats.size > MAX_WORKSPACE_TARGET_BYTES) {
				throw new AppError("workspace_fs_error", "The workspace file is too large.", 400);
			}
			const bytes = readFileSync(opened.fd);
			return {
				kind: "present",
				bytes,
				revision: sha256Hex(bytes),
				mode: stats.mode & 0o777,
			};
		} finally {
			closeSync(opened.fd);
		}
	}

	function sweepStaleTemps(parentFd: number): void {
		let entries: string[];
		try {
			entries = readdirSync(`/proc/self/fd/${parentFd}`);
		} catch {
			return;
		}
		const nowMs = Date.now();
		for (const entry of entries) {
			if (!/^\.aurora-tmp-[0-9a-f]{16}$/.test(entry)) {
				continue;
			}
			const opened = openBeneathWith(
				parentFd,
				entry,
				fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | O_CLOEXEC | fsConstants.O_NOFOLLOW,
				0,
			);
			if (opened.fd < 0) {
				continue;
			}
			try {
				const stats = fstatSync(opened.fd);
				if (!stats.isFile() || nowMs - stats.mtimeMs < STALE_TEMP_AGE_MS) {
					continue;
				}
				unlinkAt(parentFd, entry);
			} catch {
				// Stale temp sweeping is best-effort.
			} finally {
				closeSync(opened.fd);
			}
		}
	}

	function withProjectRoot<T>(
		permit: EffectPermit,
		relPath: string,
		action: "repo.read" | "repo.write",
		fn: (rootFd: number) => T,
	): T {
		assertPermitFor(permit, action, relPath);
		validateRelPath(relPath);
		if (action === "repo.write") {
			const blocked = options.getDisposableBlocked?.() ?? [];
			if (blocked.length > 0) {
				const segments = relPath.split("/");
				if (segments.some((segment) => blocked.includes(segment))) {
					throw new AppError(
						"path_denied",
						"Writing into a disposable cache directory is denied.",
						403,
						{ reason: "disposable_dir" },
					);
				}
			}
		}
		const project = options.resolveProject(permit.projectId, permit.sessionId);
		if (project === null) {
			throw new AppError("permit_mismatch", "The permit has no matching project.", 403);
		}
		const rootFd = openVerifiedRoot(project);
		try {
			return fn(rootFd);
		} finally {
			closeSync(rootFd);
		}
	}

	function replace(
		permit: EffectPermit,
		relPath: string,
		content: string,
		replaceOptions: WorkspaceReplaceOptions = {},
	): WorkspaceWriteResult {
		return withProjectRoot(permit, relPath, "repo.write", (rootFd) => {
			const segments = relPath.split("/");
			const baseName = segments[segments.length - 1] ?? "";
			const parentRel = segments.slice(0, -1).join("/") || ".";
			const parent = openBeneathWith(
				rootFd,
				parentRel,
				fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_CLOEXEC,
				0,
			);
			if (parent.fd < 0) {
				throw mapOpenErrno(parent.errno);
			}
			const parentFd = parent.fd;
			let tempCreated = false;
			let tempName = "";
			try {
				sweepStaleTemps(parentFd);
				const initial = probeTarget(parentFd, baseName);
				assertRevision(initial, replaceOptions.expectedRevision);
				const beforeRevision =
					initial.kind === "absent" ? "absent" : initial.revision;
				const mode = initial.kind === "present" ? initial.mode : 0o600;
				tempName = `.aurora-tmp-${randomBytes(8).toString("hex")}`;
				const temp = openBeneathWith(
					parentFd,
					tempName,
					fsConstants.O_WRONLY |
						fsConstants.O_CREAT |
						fsConstants.O_EXCL |
						fsConstants.O_NONBLOCK |
						O_CLOEXEC,
					mode,
				);
				if (temp.fd < 0) {
					throw mapOpenErrno(temp.errno);
				}
				tempCreated = true;
				const buffer = Buffer.from(content, "utf8");
				try {
					let offset = 0;
					while (offset < buffer.byteLength) {
						const written = writeBytes(
							temp.fd,
							buffer,
							offset,
							buffer.byteLength - offset,
						);
						if (written <= 0) {
							throw new AppError(
								"workspace_fs_error",
								"The workspace write was refused.",
								400,
							);
						}
						offset += written;
					}
					fsyncFd(temp.fd);
				} finally {
					closeSync(temp.fd);
				}
				const recheck = probeTarget(parentFd, baseName);
				assertRevision(recheck, replaceOptions.expectedRevision);
				const recheckRevision =
					recheck.kind === "absent" ? "absent" : recheck.revision;
				if (
					replaceOptions.expectedRevision === undefined &&
					recheckRevision !== beforeRevision
				) {
					throw new AppError(
						"workspace_revision_conflict",
						"The workspace file changed since it was read.",
						409,
					);
				}
				renameAt(parentFd, tempName, parentFd, baseName);
				tempCreated = false;
				try {
					fsyncFd(parentFd);
				} catch (error) {
					options.logger?.(
						`workspace_fsync_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				}
				return {
					path: relPath,
					bytes: buffer.byteLength,
					revision: sha256Hex(buffer),
				};
			} catch (error) {
				if (tempCreated) {
					unlinkAt(parentFd, tempName);
				}
				throw error;
			} finally {
				closeSync(parentFd);
			}
		});
	}

	return {
		read(permit, relPath) {
			return withProjectRoot(permit, relPath, "repo.read", (rootFd) => {
				const opened = openBeneathWith(
					rootFd,
					relPath,
					fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | O_CLOEXEC,
					0,
				);
				if (opened.fd < 0) {
					throw mapOpenErrno(opened.errno);
				}
				try {
					assertRegularFile(opened.fd);
					const bytes = readFileSync(opened.fd);
					return { content: bytes.toString("utf8"), revision: sha256Hex(bytes) };
				} finally {
					closeSync(opened.fd);
				}
			});
		},
		write(permit, relPath, content, replaceOptions) {
			const result = replace(permit, relPath, content, replaceOptions);
			return { path: result.path, bytes: result.bytes };
		},
		replace,
	};
}

export type ShellResult = {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
};

export type ShellAdapterOptions = {
	readonly resolveProject?: ProjectRootResolver;
};

export type ShellAdapter = {
	run(permit: EffectPermit, argv: readonly string[]): ShellResult;
};

export function createShellAdapter(options: ShellAdapterOptions = {}): ShellAdapter {
	return {
		run(permit, argv) {
			assertEffectPermitOpen(permit);
			if (permit.action !== "shell.exec") {
				throw new AppError(
					"permit_mismatch",
					"The permit action does not match the shell adapter.",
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
			const project = options.resolveProject?.(permit.projectId, permit.sessionId) ?? null;
			if (project === null) {
				throw new AppError(
					"permit_mismatch",
					"The permit has no matching project root.",
					403,
				);
			}
			const wrapped = permit.isolation.wrap(argv);
			const command = wrapped[0];
			if (command === undefined) {
				throw new AppError("invalid_request", "The shell command is empty.", 400);
			}
			const result = spawnSync(command, wrapped.slice(1), {
				cwd: project.rootPath,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			});
			return {
				exitCode: result.status ?? 1,
				stdout: result.stdout ?? "",
				stderr: result.stderr ?? "",
			};
		},
	};
}

export type ForgeMergeResult =
	| { readonly status: "merged" }
	| { readonly status: "head_conflict" }
	| { readonly status: "failed"; readonly message?: string };

export type ForgeMergePort = {
	mergePullRequest(request: {
		readonly target: string;
		readonly expectedHeadSha: string;
	}): Promise<ForgeMergeResult>;
};

export type ForgeMergeAdapter = {
	merge(permit: EffectPermit): Promise<{ readonly merged: true }>;
};

export function createForgeMergeAdapter(port: ForgeMergePort): ForgeMergeAdapter {
	return {
		async merge(permit) {
			assertEffectPermitOpen(permit);
			if (permit.action !== "pr.merge" || permit.capability !== "merge") {
				throw new AppError(
					"permit_mismatch",
					"The permit action does not match the forge merge adapter.",
					403,
				);
			}
			if (permit.expectedHeadSha === undefined || permit.expectedHeadSha === "") {
				throw new AppError(
					"permit_mismatch",
					"The permit carries no expected head SHA.",
					403,
				);
			}
			const result = await port.mergePullRequest({
				target: permit.canonicalTarget,
				expectedHeadSha: permit.expectedHeadSha,
			});
			if (result.status === "head_conflict") {
				throw new AppError(
					"head_mismatch",
					"The pull request head changed before the merge.",
					409,
				);
			}
			if (result.status === "failed") {
				throw new AppError(
					"forge_failed",
					result.message ?? "The forge refused the merge.",
					502,
				);
			}
			return { merged: true };
		},
	};
}

export {
	createShellRunner,
	type ShellRunResult,
	type ShellRunner,
	type ShellRunnerOptions,
} from "./shell-runner";

export {
	createWorktreePool,
	ignoredManifestSensitivePaths,
	parseIgnoredManifest,
	readManifestFromJson,
	resetWorktreePoolCachesForTests,
	serializeIgnoredManifest,
	type AcquireInput,
	type ConfirmDiscardBody,
	type ConfirmIgnoredBody,
	type IgnoredManifest,
	type IgnoredManifestEntry,
	type LeaseLiveness,
	type OrphanLease,
	type ProbeInput,
	type ReconcileInput,
	type ReleaseOptions,
	type ReleaseOutcome,
	type WorktreeLease,
	type WorktreePool,
	type WorktreeSettings,
} from "./worktree-pool";
