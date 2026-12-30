import type {
	AuthOperationOptions,
	Credential,
	CredentialInfo,
	CredentialStore,
} from "@earendil-works/pi-ai";
import {
	closeSync,
	constants as fsConstants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { dirname } from "node:path";
import type { Redactor } from "../../redaction";

export class AuthFileError extends Error {
	readonly code: "auth_unreadable";

	constructor(message = "The Pi credential file is unreadable.") {
		super(message);
		this.name = "AuthFileError";
		this.code = "auth_unreadable";
	}
}

export class ProviderAuthExpiredError extends Error {
	readonly code = "provider_auth_expired";

	constructor(providerId: string) {
		super(`Pi login for ${providerId} needs renewal in pi.`);
		this.name = "ProviderAuthExpiredError";
	}
}

type FileIdentity = {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
};

type ParsedAuth = {
	readonly identity: FileIdentity;
	readonly credentials: Map<string, Credential>;
	readonly commandKeys: Set<string>;
};

export type PiAuthFileStoreOptions = {
	readonly path: string;
	readonly redactor: Redactor;
	readonly now?: () => Date;
};

const MAX_AUTH_BYTES = 1024 * 1024;
const OAUTH_VALIDITY_MS = 5 * 60 * 1000;
const PARSE_RETRIES = 3;
const PARSE_RETRY_MS = 50;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function identityOf(stats: {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}): FileIdentity {
	return {
		dev: stats.dev,
		ino: stats.ino,
		size: stats.size,
		mtimeNs: stats.mtimeNs,
		ctimeNs: stats.ctimeNs,
	};
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

function isMissing(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}

export class PiAuthFileReadOnlyStore implements CredentialStore {
	readonly #path: string;
	readonly #redactor: Redactor;
	readonly #now: () => Date;
	readonly #expired = new Set<string>();
	#cached: ParsedAuth | null = null;

	constructor(options: PiAuthFileStoreOptions) {
		this.#path = options.path;
		this.#redactor = options.redactor;
		this.#now = options.now ?? (() => new Date());
	}

	get path(): string {
		return this.#path;
	}

	commandKeyProvider(providerId: string): boolean {
		const parsed = this.#cached ?? this.#tryLoadSync();
		return parsed?.commandKeys.has(providerId) ?? false;
	}

	expiryFlagged(providerId: string): boolean {
		return this.#expired.has(providerId);
	}

	preload(): void {
		this.#tryLoadSync();
	}

	async preloadSecrets(): Promise<void> {
		try {
			await this.#load();
		} catch {
			// Preflight reports an unreadable file with its typed detail.
		}
	}

	clearExpiryFlag(providerId: string): void {
		this.#expired.delete(providerId);
	}

	oauthExpiring(providerId: string): boolean {
		const parsed = this.#cached ?? this.#tryLoadSync();
		const credential = parsed?.credentials.get(providerId);
		return credential?.type === "oauth" && this.#isExpiring(credential);
	}

	#isExpiring(credential: Extract<Credential, { type: "oauth" }>): boolean {
		if (typeof credential.expires !== "number") {
			return true;
		}
		return this.#now().getTime() + OAUTH_VALIDITY_MS >= credential.expires;
	}

	#readRawFile(identity: FileIdentity): string {
		const resolved = realpathSync(this.#path);
		const fileStats = statSync(resolved, { bigint: true });
		if (!fileStats.isFile()) {
			throw new AuthFileError();
		}
		if (fileStats.size > BigInt(MAX_AUTH_BYTES)) {
			throw new AuthFileError();
		}
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (uid >= 0 && Number(fileStats.uid) !== uid) {
			throw new AuthFileError();
		}
		if ((Number(fileStats.mode) & 0o077) !== 0) {
			throw new AuthFileError();
		}
		const parentStats = statSync(dirname(resolved));
		if (!parentStats.isDirectory()) {
			throw new AuthFileError();
		}
		if (uid >= 0 && parentStats.uid !== uid) {
			throw new AuthFileError();
		}
		if ((parentStats.mode & 0o022) !== 0) {
			throw new AuthFileError();
		}
		const fd = openSync(resolved, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
		try {
			const stats = fstatSync(fd);
			if (!stats.isFile()) {
				throw new AuthFileError();
			}
			if (stats.size > MAX_AUTH_BYTES) {
				throw new AuthFileError();
			}
			if (uid >= 0 && stats.uid !== uid) {
				throw new AuthFileError();
			}
			if ((stats.mode & 0o077) !== 0) {
				throw new AuthFileError();
			}
			const size = Number(stats.size);
			const buffer = Buffer.alloc(size);
			let offset = 0;
			while (offset < size) {
				const read = readSync(fd, buffer, offset, size - offset, offset);
				if (read <= 0) {
					break;
				}
				offset += read;
			}
			void identity;
			return buffer.subarray(0, offset).toString("utf8");
		} finally {
			closeSync(fd);
		}
	}

	#parse(raw: string): { credentials: Map<string, Credential>; commandKeys: Set<string> } {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw) as unknown;
		} catch {
			throw new Error("parse_failed");
		}
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new AuthFileError();
		}
		const credentials = new Map<string, Credential>();
		const commandKeys = new Set<string>();
		for (const [providerId, value] of Object.entries(parsed)) {
			if (providerId.startsWith("!")) {
				continue;
			}
			if (value === null || typeof value !== "object" || Array.isArray(value)) {
				throw new AuthFileError();
			}
			const record = value as Record<string, unknown>;
			if (record.type === "api_key") {
				if (typeof record.key === "string" && record.key.startsWith("!")) {
					commandKeys.add(providerId);
					continue;
				}
				const credential: Credential = { type: "api_key" };
				if (typeof record.key === "string") {
					credential.key = record.key;
					if (record.key.length >= 8) {
						this.#redactor.addSecret(record.key);
					}
				}
				if (record.env !== undefined) {
					if (record.env === null || typeof record.env !== "object" || Array.isArray(record.env)) {
						throw new AuthFileError();
					}
					const env: Record<string, string> = {};
					for (const [key, entry] of Object.entries(record.env as Record<string, unknown>)) {
						if (typeof entry === "string") {
							env[key] = entry;
							if (entry.length >= 8) {
								this.#redactor.addSecret(entry);
							}
						}
					}
					credential.env = env;
				}
				credentials.set(providerId, credential);
				continue;
			}
			if (record.type === "oauth") {
				if (typeof record.access !== "string" || typeof record.refresh !== "string" || typeof record.expires !== "number") {
					throw new AuthFileError();
				}
				const credential: Credential = {
					type: "oauth",
					access: record.access,
					refresh: record.refresh,
					expires: record.expires,
				};
				if (record.access.length >= 8) {
					this.#redactor.addSecret(record.access);
				}
				if (record.refresh.length >= 8) {
					this.#redactor.addSecret(record.refresh);
				}
				for (const [key, entry] of Object.entries(record)) {
					if (key === "type" || key === "access" || key === "refresh" || key === "expires") {
						continue;
					}
					if (typeof entry === "string" && key !== "type") {
						(credential as Record<string, unknown>)[key] = entry;
						if (entry.length >= 8) {
							this.#redactor.addSecret(entry);
						}
					} else if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
						const nested: Record<string, string> = {};
						for (const [nestedKey, nestedValue] of Object.entries(entry as Record<string, unknown>)) {
							if (typeof nestedValue === "string") {
								nested[nestedKey] = nestedValue;
								if (nestedValue.length >= 8) {
									this.#redactor.addSecret(nestedValue);
								}
							}
						}
						(credential as Record<string, unknown>)[key] = nested;
					}
				}
				credentials.set(providerId, credential);
				continue;
			}
			throw new AuthFileError();
		}
		return { credentials, commandKeys };
	}

	#readOnce(): ParsedAuth | null {
		let resolved: string;
		try {
			resolved = realpathSync(this.#path);
		} catch (error) {
			if (isMissing(error)) {
				return null;
			}
			throw new AuthFileError();
		}
		let stats: ReturnType<typeof statSync>;
		try {
			stats = statSync(resolved, { bigint: true });
		} catch (error) {
			if (isMissing(error)) {
				return null;
			}
			throw new AuthFileError();
		}
		if (!stats.isFile()) {
			throw new AuthFileError();
		}
		const identity = identityOf(stats);
		if (this.#cached !== null && sameIdentity(this.#cached.identity, identity)) {
			return this.#cached;
		}
		// Check the parent directory before opening or parsing.
		const parentStats = statSync(dirname(resolved));
		const uid = typeof process.getuid === "function" ? process.getuid() : -1;
		if (uid >= 0 && parentStats.uid !== uid) {
			throw new AuthFileError();
		}
		if (!parentStats.isDirectory() || (parentStats.mode & 0o022) !== 0) {
			throw new AuthFileError();
		}
		const raw = this.#readRawFile(identity);
		const parsed = this.#parse(raw);
		return { identity, ...parsed };
	}

	#tryLoadSync(): ParsedAuth | null {
		try {
			const parsed = this.#readOnce();
			if (parsed !== null) {
				this.#cached = parsed;
			}
			return parsed;
		} catch {
			return null;
		}
	}

	async #load(): Promise<ParsedAuth> {
		for (let attempt = 0; attempt < PARSE_RETRIES; attempt += 1) {
			try {
				const parsed = this.#readOnce();
				if (parsed === null) {
					this.#cached = null;
					return {
						identity: {
							dev: 0n,
							ino: 0n,
							size: 0n,
							mtimeNs: 0n,
							ctimeNs: 0n,
						},
						credentials: new Map(),
						commandKeys: new Set(),
					};
				}
				this.#cached = parsed;
				return parsed;
			} catch (error) {
				if (error instanceof AuthFileError) {
					throw error;
				}
				if (error instanceof Error && error.message === "parse_failed") {
					if (attempt + 1 < PARSE_RETRIES) {
						await sleep(PARSE_RETRY_MS);
					}
					continue;
				}
				throw error;
			}
		}
		throw new AuthFileError();
	}

	async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
		const parsed = await this.#load();
		const credential = parsed.credentials.get(providerId);
		return credential === undefined ? undefined : (structuredClone(credential) as Credential);
	}

	async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		const parsed = await this.#load();
		const infos: CredentialInfo[] = [];
		for (const [providerId, credential] of parsed.credentials) {
			infos.push({ providerId, type: credential.type });
		}
		return infos;
	}

	async modify(
		providerId: string,
		_fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		_options?: AuthOperationOptions,
	): Promise<Credential | undefined> {
		const parsed = await this.#load();
		const credential = parsed.credentials.get(providerId);
		if (credential === undefined) {
			return undefined;
		}
		const current = structuredClone(credential) as Credential;
		if (current.type === "oauth" && this.#isExpiring(current)) {
			this.#expired.add(providerId);
			throw new ProviderAuthExpiredError(providerId);
		}
		return current;
	}

	async delete(_providerId: string, _options?: AuthOperationOptions): Promise<void> {
		throw new Error("delete_refused");
	}
}

export function createPiAuthFileStore(options: PiAuthFileStoreOptions): PiAuthFileReadOnlyStore {
	return new PiAuthFileReadOnlyStore(options);
}

