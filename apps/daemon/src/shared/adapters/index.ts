import { spawnSync } from "node:child_process";
import { dlopen, FFIType, ptr, toArrayBuffer } from "bun:ffi";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readFileSync,
	writeSync,
} from "node:fs";
import { isAbsolute } from "node:path";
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
};

export type ProjectRootResolver = (projectId: string | null) => ProjectRoot | null;

export type WorkspaceFsOptions = {
	readonly resolveProject: ProjectRootResolver;
	readonly disableOpenAt2?: boolean;
};

export type WorkspaceWriteResult = {
	readonly path: string;
	readonly bytes: number;
};

export type WorkspaceFs = {
	read(permit: EffectPermit, relPath: string): string;
	write(permit: EffectPermit, relPath: string, content: string): WorkspaceWriteResult;
};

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
				typeof libc.symbols.__errno_location === "function"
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

function openBeneath(
	libc: LibcHandle,
	dirfd: number,
	relPath: string,
	flags: number,
	mode: number,
): { fd: number; errno: number } {
	const how = new BigUint64Array([BigInt(flags), BigInt(mode), AT_RESOLVE]);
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

function validateRelPath(relPath: string): void {
	if (relPath === "" || isAbsolute(relPath) || relPath.includes("\0")) {
		throw new AppError(
			"path_outside_workspace",
			"The workspace path escapes the registered project.",
			400,
		);
	}
	const segments = relPath.split("/");
	if (segments.includes("..")) {
		throw new AppError(
			"path_outside_workspace",
			"The workspace path escapes the registered project.",
			400,
		);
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
		return rootFd;
	} catch (error) {
		closeSync(rootFd);
		throw error;
	}
}

export function createWorkspaceFs(options: WorkspaceFsOptions): WorkspaceFs {
	return {
		read(permit, relPath) {
			assertPermitFor(permit, "repo.read", relPath);
			validateRelPath(relPath);
			if (!openAt2Available(options) || libcState.kind !== "ok") {
				throw new AppError(
					"workspace_fs_unsupported",
					"This system does not support openat2 constrained opens.",
					501,
				);
			}
			const libc = libcState.libc;
			const project = options.resolveProject(permit.projectId);
			if (project === null) {
				throw new AppError("permit_mismatch", "The permit has no matching project.", 403);
			}
			const rootFd = openVerifiedRoot(project);
			try {
				const opened = openBeneath(
					libc,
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
					return readFileSync(opened.fd, "utf8");
				} finally {
					closeSync(opened.fd);
				}
			} finally {
				closeSync(rootFd);
			}
		},
		write(permit, relPath, content) {
			assertPermitFor(permit, "repo.write", relPath);
			validateRelPath(relPath);
			if (!openAt2Available(options) || libcState.kind !== "ok") {
				throw new AppError(
					"workspace_fs_unsupported",
					"This system does not support openat2 constrained opens.",
					501,
				);
			}
			const libc = libcState.libc;
			const project = options.resolveProject(permit.projectId);
			if (project === null) {
				throw new AppError("permit_mismatch", "The permit has no matching project.", 403);
			}
			const rootFd = openVerifiedRoot(project);
			try {
				const opened = openBeneath(
					libc,
					rootFd,
					relPath,
					fsConstants.O_WRONLY |
						fsConstants.O_CREAT |
						fsConstants.O_TRUNC |
						fsConstants.O_NONBLOCK |
						O_CLOEXEC,
					0o644,
				);
				if (opened.fd < 0) {
					throw mapOpenErrno(opened.errno);
				}
				try {
					assertRegularFile(opened.fd);
					const buffer = Buffer.from(content, "utf8");
					let offset = 0;
					while (offset < buffer.byteLength) {
						const written = writeSync(
							opened.fd,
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
					return { path: relPath, bytes: buffer.byteLength };
				} finally {
					closeSync(opened.fd);
				}
			} finally {
				closeSync(rootFd);
			}
		},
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
			const project = options.resolveProject?.(permit.projectId) ?? null;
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
