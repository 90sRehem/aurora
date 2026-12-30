import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type {
	AuroraPaths,
} from "@aurora/runner";
import { findSessionById, type SessionRecord } from "../../entities/session";
import { createProjectRepository } from "../../entities/project";
import {
	OPEN_PATH_FLAG,
	openBeneathConstrained,
	openProcFdReadOnly,
	openRootDirectory,
} from "../../shared/adapters";
import { AppError } from "../../shared/errors";
import { gitRunAsync } from "../../shared/git";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import type { Redactor } from "../../shared/redaction";
import { unitOfWork, type Store } from "../../shared/store";

export type WorkspaceFilesDeps = {
	readonly store: Store;
	readonly redactor: Redactor;
	readonly paths: AuroraPaths;
	readonly getProjectsRoot: () => string;
	readonly probeLease?: (session: SessionRecord) => Promise<"live" | "gone" | "error">;
	readonly onWorktreeLost?: (sessionId: string) => void;
	readonly logger?: (line: string) => void;
	readonly now?: () => number;
};

export type FilesScope = "projects_root" | "project" | "session";

export type FileEntryView = {
	readonly name: string;
	readonly kind: "file" | "dir" | "symlink" | "other";
	readonly size: number;
	readonly git: "M" | "A" | "?" | null;
	readonly sensitive: boolean;
};

type ResolvedRoot = {
	readonly scope: FilesScope;
	readonly id: string | null;
	readonly path: string;
	readonly label: string;
	readonly session: SessionRecord | null;
};

const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", "secrets"]);
const SENSITIVE_EXACT = new Set([
	".npmrc",
	".netrc",
	".git-credentials",
	".pgpass",
	".pypirc",
	".htpasswd",
	".dockercfg",
	"auth.json",
	"daemon.json",
	"kubeconfig",
]);
const SENSITIVE_SUFFIXES = [
	".pem",
	".key",
	".p12",
	".pfx",
	".jks",
	".keystore",
	".kdbx",
	".tfvars",
];
const SENSITIVE_PREFIXES = [
	".env",
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	"terraform.tfstate",
	"credentials",
];

export function isSensitivePath(relPath: string): boolean {
	const segments = relPath.split("/").filter((segment) => segment !== "");
	for (const segment of segments) {
		if (SENSITIVE_DIRS.has(segment.toLowerCase())) {
			return true;
		}
	}
	const name = (segments[segments.length - 1] ?? "").toLowerCase();
	if (SENSITIVE_EXACT.has(name)) return true;
	if (SENSITIVE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
	if (SENSITIVE_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
	return /^service-account.*\.json$/.test(name);
}

function realpathOrNull(path: string): string | null {
	try {
		return realpathSync(path);
	} catch {
		return null;
	}
}

function isSameOrAncestor(ancestor: string, candidate: string): boolean {
	return ancestor === candidate || candidate.startsWith(`${ancestor}/`);
}

function rootIdentityOf(stats: { readonly ino: bigint; readonly birthtimeNs: bigint }): string {
	return stats.birthtimeNs === 0n ? String(stats.ino) : `${stats.ino}:${stats.birthtimeNs}`;
}

function expandProjectsRoot(raw: string): string {
	const homePath = home();
	if (raw === "~") return resolve(homePath);
	if (raw.startsWith("~/")) return resolve(homePath, raw.slice(2));
	return resolve(raw);
}

function home(): string {
	return resolve(process.env.HOME ?? homedir());
}

async function branchLabel(realRoot: string): Promise<string> {
	const gitDir = gitDirOfRoot(realRoot);
	if (gitDir === null) return "";
	const branch = await gitRunAsync(["rev-parse", "--abbrev-ref", "HEAD"], {
		gitDir,
		workTree: realRoot,
		timeoutMs: 2000,
		maxBytes: 16 * 1024,
	});
	if (branch.exitCode !== 0 || branch.timedOut) return "";
	const name = branch.stdout.trim();
	if (name !== "" && name !== "HEAD") return name;
	const short = await gitRunAsync(["rev-parse", "--short", "HEAD"], {
		gitDir,
		workTree: realRoot,
		timeoutMs: 2000,
		maxBytes: 16 * 1024,
	});
	if (short.exitCode !== 0 || short.timedOut) return "";
	return short.stdout.trim();
}

function verifyWorktreeRoot(session: SessionRecord, realPath: string): void {
	let stats;
	try {
		stats = statSync(realPath, { bigint: true });
	} catch {
		throw new AppError("root_unavailable", "The session root is unavailable.", 409);
	}
	const identity = rootIdentityOf(stats);
	if (session.worktreeRootIdentity !== null && session.worktreeRootIdentity !== identity) {
		throw new AppError("root_unavailable", "The session root changed.", 409);
	}
	if (session.worktreeGitDir !== null) {
		const pointer = gitDirOfRoot(realPath);
		if (pointer === null || resolve(pointer) !== resolve(session.worktreeGitDir)) {
			throw new AppError("root_unavailable", "The session root changed.", 409);
		}
	}
}

function gitDirOfRoot(realPath: string): string | null {
	const gitPath = join(realPath, ".git");
	let stats;
	try {
		stats = statSync(gitPath);
	} catch {
		return null;
	}
	if (stats.isDirectory()) return gitPath;
	if (!stats.isFile()) return null;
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

function validateFilesPath(raw: string, allowEmpty: boolean): string {
	if (raw.includes("\0") || raw.startsWith("/")) {
		throw new AppError("invalid_path", "The file path is invalid.", 400);
	}
	if (raw === "") {
		if (allowEmpty) return "";
		throw new AppError("invalid_path", "The file path is invalid.", 400);
	}
	if (raw.split("/").some((segment) => segment === "")) {
		throw new AppError("invalid_path", "The file path is invalid.", 400);
	}
	const segments: string[] = [];
	for (const segment of raw.split("/")) {
		if (segment === ".") continue;
		if (segment === ".." || segment.toLowerCase() === ".git") {
			throw new AppError("invalid_path", "The file path is invalid.", 400);
		}
		segments.push(segment);
	}
	return segments.join("/");
}

function mapBeneathError(errno: number, pathError = true): AppError {
	if (errno === 40 || errno === 20) {
		return new AppError("symlink_refused", "Symlinks are not followed.", 400);
	}
	if (errno === 2) {
		if (pathError) {
			return new AppError("path_not_found", "The path was not found.", 404);
		}
		return new AppError("root_not_found", "The root was not found.", 404);
	}
	if (errno === 1 || errno === 13) {
		return new AppError("invalid_path", "The path cannot be opened.", 400);
	}
	return new AppError("invalid_path", "The file path is invalid.", 400);
}

export function createWorkspaceFilesService(deps: WorkspaceFilesDeps) {
	const projectRepository = createProjectRepository();
	const now = deps.now ?? (() => Date.now());
	const markerCache = new Map<
		string,
		{ readonly at: number; readonly headMtime: number; readonly indexMtime: number; readonly markers: Map<string, "M" | "A" | "?"> }
	>();

	function isDeniedRoot(realRoot: string): boolean {
		const realHome = realpathOrNull(home()) ?? resolve(home());
		const profileReal = realpathOrNull(deps.paths.profileDir) ?? resolve(deps.paths.profileDir);
		if (realRoot === "/") return true;
		if (realRoot === realHome || isSameOrAncestor(realRoot, realHome)) return true;
		if (
			realRoot === profileReal ||
			isSameOrAncestor(realRoot, profileReal) ||
			isSameOrAncestor(profileReal, realRoot)
		) {
			return true;
		}
		for (const sensitive of [
			join(realHome, ".ssh"),
			join(realHome, ".aws"),
			join(realHome, ".gnupg"),
			join(realHome, ".pi"),
			join(realHome, ".config", "aurora"),
		]) {
			if (isSameOrAncestor(realRoot, sensitive) || isSameOrAncestor(sensitive, realRoot)) {
				return true;
			}
		}
		return false;
	}

	function validateRootDirectory(rawPath: string): string {
		const real = realpathOrNull(rawPath);
		if (real === null) {
			throw new AppError("root_not_found", "The root directory was not found.", 404);
		}
		let stats;
		try {
			stats = statSync(real);
		} catch {
			throw new AppError("root_not_found", "The root directory was not found.", 404);
		}
		if (!stats.isDirectory() || isDeniedRoot(real)) {
			throw new AppError("root_not_found", "The root directory was not found.", 404);
		}
		return real;
	}

	async function resolveRoot(scope: FilesScope, id: string | null): Promise<ResolvedRoot> {
		if (scope === "projects_root") {
			const real = validateRootDirectory(expandProjectsRoot(deps.getProjectsRoot()));
			return { scope, id: null, path: real, label: "", session: null };
		}
		if (scope === "project") {
			if (id === null) throw new AppError("root_not_found", "The project was not found.", 404);
			const project = unitOfWork(deps.store, (tx) => projectRepository.findById(tx, id));
			if (project === null) throw new AppError("root_not_found", "The project was not found.", 404);
			const real = validateRootDirectory(project.rootPath);
			const label = await branchLabel(real);
			return { scope, id, path: real, label, session: null };
		}
		if (id === null) throw new AppError("root_not_found", "The session was not found.", 404);
		const session = unitOfWork(deps.store, (tx) => findSessionById(tx, id));
		if (session === null) throw new AppError("root_not_found", "The session was not found.", 404);
		if (session.worktreeProvider !== null) {
			const state = session.worktreeState;
			if (state === "released" || state === "lost" || state === null) {
				throw new AppError("root_unavailable", "The session root is unavailable.", 409);
			}
			if (state === "releasing" || state === "discarding") {
				throw new AppError("root_unavailable", "The session root is unavailable.", 409);
			}
			const rawPath = session.worktreePath ?? "";
			const real = validateRootDirectory(rawPath);
			if (state === "leased") {
				if (session.status !== "open") {
					throw new AppError("root_unavailable", "The session root is unavailable.", 409);
				}
				verifyWorktreeRoot(session, real);
				if (deps.probeLease !== undefined) {
					const liveness = await deps.probeLease(session);
					if (liveness === "gone") {
						deps.onWorktreeLost?.(session.id);
						throw new AppError("worktree_lost", "The worktree lease is gone.", 409);
					}
					if (liveness === "error") {
						throw new AppError("root_unavailable", "The session root is unavailable.", 409);
					}
				}
			}
			return {
				scope,
				id,
				path: real,
				label: session.worktreeLabel ?? "",
				session,
			};
		}
		let rootPath: string;
		if (session.projectId !== null) {
			const project = unitOfWork(deps.store, (tx) =>
				projectRepository.findById(tx, session.projectId ?? ""),
			);
			if (project === null) throw new AppError("root_not_found", "The project was not found.", 404);
			rootPath = project.rootPath;
		} else {
			rootPath = session.cwd;
		}
		const real = validateRootDirectory(rootPath);
		const label = await branchLabel(real);
		return { scope, id, path: real, label, session };
	}

	async function gitMarkers(
		realRoot: string,
	): Promise<Map<string, "M" | "A" | "?">> {
		const gitDir = gitDirOfRoot(realRoot);
		if (gitDir === null) return new Map();
		let headMtime = 0;
		let indexMtime = 0;
		try {
			headMtime = statSync(join(gitDir, "HEAD")).mtimeMs;
		} catch {
			headMtime = 0;
		}
		try {
			indexMtime = statSync(join(gitDir, "index")).mtimeMs;
		} catch {
			indexMtime = 0;
		}
		const cached = markerCache.get(realRoot);
		if (
			cached !== undefined &&
			now() - cached.at < 5000 &&
			cached.headMtime === headMtime &&
			cached.indexMtime === indexMtime
		) {
			return cached.markers;
		}
		const markers = new Map<string, "M" | "A" | "?">();
		const result = await gitRunAsync(["status", "--porcelain=v1", "-z"], {
			gitDir,
			workTree: realRoot,
			timeoutMs: 2000,
			maxBytes: 256 * 1024,
		});
		if (result.exitCode === 0 && !result.timedOut) {
			const tokens = result.stdout.split("\0");
			for (let index = 0; index < tokens.length; index += 1) {
				const token = tokens[index] ?? "";
				if (token.length < 4) continue;
				const status = token.slice(0, 2);
				const path = token.slice(3).replace(/\/$/, "");
				if (status.startsWith("R") || status.startsWith("C")) {
					index += 1;
				}
				if (path === "") continue;
				const marker = status.includes("?")
					? "?"
					: status.startsWith("A")
						? "A"
						: "M";
				markers.set(path, marker);
			}
		}
		markerCache.set(realRoot, { at: now(), headMtime, indexMtime, markers });
		return markers;
	}

	async function listFiles(input: {
		readonly scope: FilesScope;
		readonly id: string | null;
		readonly path: string;
	}) {
		const relPath = validateFilesPath(input.path, true);
		const root = await resolveRoot(input.scope, input.id);
		const rootOpen = openRootDirectory(root.path);
		if (rootOpen.fd < 0) {
			throw new AppError("root_not_found", "The root directory was not found.", 404);
		}
		let dirFd = rootOpen.fd;
		let dirToClose = false;
		try {
			if (relPath !== "") {
				const opened = openBeneathConstrained(
					rootOpen.fd,
					relPath,
					fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | 0x80000,
					0,
				);
				if (opened.fd < 0) {
					throw mapBeneathError(opened.errno, true);
				}
				dirFd = opened.fd;
				dirToClose = true;
			}
			let names: string[];
			try {
				names = readdirSync(`/proc/self/fd/${dirFd}`);
			} catch {
				throw new AppError("path_not_found", "The path was not found.", 404);
			}
			let rawTruncated = false;
			if (names.length > 20000) {
				names = names.slice(0, 20000);
				rawTruncated = true;
			}
			const markers = await gitMarkers(root.path);
			const details: Array<{
				readonly rawName: string;
				readonly kind: FileEntryView["kind"];
				readonly size: number;
			}> = [];
			for (const rawName of names) {
				if (rawName.toLowerCase() === ".git") continue;
				let kind: FileEntryView["kind"] = "other";
				let size = 0;
				const opened = openBeneathConstrained(
					dirFd,
					rawName,
					OPEN_PATH_FLAG | 0x20000 | 0x80000,
					0,
					{ noSymlinks: false },
				);
				if (opened.fd >= 0) {
					try {
						const stats = fstatSync(opened.fd, { bigint: true });
						if (stats.isSymbolicLink()) kind = "symlink";
						else if (stats.isDirectory()) kind = "dir";
						else if (stats.isFile()) kind = "file";
						else kind = "other";
						size = Number(stats.size);
					} finally {
						closeSync(opened.fd);
					}
				}
				details.push({ rawName, kind, size });
			}
			details.sort((left, right) => {
				const leftDir = left.kind === "dir" ? 0 : 1;
				const rightDir = right.kind === "dir" ? 0 : 1;
				if (leftDir !== rightDir) return leftDir - rightDir;
				return left.rawName < right.rawName ? -1 : left.rawName > right.rawName ? 1 : 0;
			});
			const entries: FileEntryView[] = details.map((detail) => {
				const fullPath =
					relPath === "" ? detail.rawName : `${relPath}/${detail.rawName}`;
				const git =
					detail.kind === "file" || detail.kind === "symlink"
						? (markers.get(fullPath) ?? null)
						: (markers.get(fullPath) ?? null);
				return {
					name: deps.redactor.redact(detail.rawName),
					kind: detail.kind,
					size: detail.size,
					git,
					sensitive: isSensitivePath(fullPath),
				};
			});
			const truncatedByCap = entries.length > 2000;
			return {
				root: {
					kind: root.scope,
					label: deps.redactor.redact(root.label),
					path: deps.redactor.redact(root.path),
				},
				path: deps.redactor.redact(relPath),
				entries: entries.slice(0, 2000),
				truncated: rawTruncated || truncatedByCap,
			};
		} finally {
			if (dirToClose) closeSync(dirFd);
			closeSync(rootOpen.fd);
		}
	}

	async function fileContent(input: {
		readonly scope: FilesScope;
		readonly id: string | null;
		readonly path: string;
	}) {
		const relPath = validateFilesPath(input.path, false);
		const root = await resolveRoot(input.scope, input.id);
		const rootOpen = openRootDirectory(root.path);
		if (rootOpen.fd < 0) {
			throw new AppError("root_not_found", "The root directory was not found.", 404);
		}
		try {
			const opened = openBeneathConstrained(
				rootOpen.fd,
				relPath,
				OPEN_PATH_FLAG | 0x20000 | 0x80000,
				0,
			);
			if (opened.fd < 0) {
				if (opened.errno === 40) {
					throw new AppError("symlink_refused", "Symlinks are not followed.", 400);
				}
				throw mapBeneathError(opened.errno, true);
			}
			try {
				const stats = fstatSync(opened.fd, { bigint: true });
				if (stats.isSymbolicLink()) {
					throw new AppError("symlink_refused", "Symlinks are not followed.", 400);
				}
				if (!stats.isFile() || stats.nlink !== 1n) {
					throw new AppError("not_regular", "The path is not a regular file.", 400);
				}
				const size = Number(stats.size);
				if (isSensitivePath(relPath)) {
					return {
						path: deps.redactor.redact(relPath),
						size,
						binary: false,
						contentOmitted: "sensitive",
						truncated: false,
						text: "",
					};
				}
				const readFd = openProcFdReadOnly(opened.fd);
				try {
					const cap = Math.min(size, 256 * 1024);
					const buffer = Buffer.alloc(cap);
					let offset = 0;
					while (offset < cap) {
						const read = readSync(readFd, buffer, offset, cap - offset, offset);
						if (read <= 0) break;
						offset += read;
					}
					const bytes = buffer.subarray(0, offset);
					const truncated = size > 256 * 1024 || bytes.length < size;
					const binary = bytes.subarray(0, 8192).includes(0);
					return {
						path: deps.redactor.redact(relPath),
						size,
						binary,
						contentOmitted: null,
						truncated: binary ? false : truncated,
						text: binary ? "" : deps.redactor.redact(bytes.toString("utf8")),
					};
				} finally {
					closeSync(readFd);
				}
			} finally {
				closeSync(opened.fd);
			}
		} finally {
			closeSync(rootOpen.fd);
		}
	}

	async function sessionRoot(id: string) {
		const session = unitOfWork(deps.store, (tx) => findSessionById(tx, id));
		if (session === null) {
			throw new AppError("session_not_found", "The session was not found.", 404);
		}
		const resolved = await resolveRoot("session", id);
		const kind =
			session.worktreeProvider !== null
				? "worktree"
				: session.projectId !== null
					? "project"
					: "cwd";
		return {
			root: {
				kind,
				path: deps.redactor.redact(resolved.path),
				label: deps.redactor.redact(resolved.label),
			},
		};
	}

	return {
		listFiles,
		fileContent,
		sessionRoot,
	};
}

export type WorkspaceFilesService = ReturnType<typeof createWorkspaceFilesService>;

function parseFilesQuery(url: URL, requirePath: boolean): {
	readonly scope: FilesScope;
	readonly id: string | null;
	readonly path: string;
} {
	const scopeRaw = url.searchParams.get("scope");
	if (scopeRaw !== "projects_root" && scopeRaw !== "project" && scopeRaw !== "session") {
		throw new AppError("invalid_request", "The files query is invalid.", 400, {
			issues: [{ path: "scope", message: "scope must be projects_root, project or session." }],
		});
	}
	const id = url.searchParams.get("id");
	if ((scopeRaw === "project" || scopeRaw === "session") && (id === null || id === "")) {
		throw new AppError("invalid_request", "The files query is invalid.", 400, {
			issues: [{ path: "id", message: "id is required for this scope." }],
		});
	}
	const path = url.searchParams.get("path") ?? "";
	if (requirePath && path === "") {
		throw new AppError("invalid_request", "The files query is invalid.", 400, {
			issues: [{ path: "path", message: "path is required." }],
		});
	}
	return { scope: scopeRaw, id, path };
}

export function listFilesRoute(service: WorkspaceFilesService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/files",
		allowedDetails: ["issues"],
		handler: async ({ url }) => {
			const query = parseFilesQuery(url, false);
			const result = await service.listFiles(query);
			return jsonResponse(200, result);
		},
	};
}

export function fileContentRoute(service: WorkspaceFilesService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/files/content",
		allowedDetails: ["issues"],
		handler: async ({ url }) => {
			const query = parseFilesQuery(url, true);
			const result = await service.fileContent(query);
			return jsonResponse(200, result);
		},
	};
}

export function sessionRootRoute(service: WorkspaceFilesService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/sessions/:id/root",
		allowedDetails: [],
		handler: async ({ params }) => {
			const result = await service.sessionRoot(params.id ?? "");
			return jsonResponse(200, result);
		},
	};
}
