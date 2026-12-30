import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	renameSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";

export type DrizzleDb = ReturnType<typeof drizzle>;

export type Store = {
	readonly sqlite: Database;
	readonly db: DrizzleDb;
	readonly path: string;
	readonly hookErrorLogger?: (line: string) => void;
};

export type OpenStoreOptions = {
	readonly logger?: (line: string) => void;
};

export type StoreStartupErrorCode =
	| "schema_too_new"
	| "migration_failed"
	| "migration_gap"
	| "tx_async";

export class StoreStartupError extends Error {
	readonly code: StoreStartupErrorCode;

	constructor(code: StoreStartupErrorCode, message: string) {
		super(message);
		this.name = "StoreStartupError";
		this.code = code;
	}
}

export type Migration = {
	readonly version: number;
	readonly name: string;
	readonly statements: readonly string[];
	readonly foreignKeys?: "off";
};

export type MigrationOutcome = {
	readonly fromVersion: number;
	readonly toVersion: number;
	readonly applied: readonly string[];
	readonly backupPath: string | null;
};

export type RunMigrationsOptions = {
	readonly store: Store;
	readonly migrations: readonly Migration[];
	readonly profileDir: string;
	readonly instanceId: string;
	readonly now?: () => Date;
};

export type TxHook = () => void | Promise<void>;

export type TxScope = {
	readonly db: DrizzleDb;
	afterCommit(fn: TxHook): void;
	afterRollback(fn: TxHook): void;
};

export type UnitOfWorkOptions = {
	readonly onHookError?: (error: unknown) => void;
};

export type ExclusiveLock = {
	release(): void;
};

export function acquireExclusiveLock(lockPath: string): ExclusiveLock | null {
	const database = new Database(lockPath, { create: true });
	try {
		database.exec("PRAGMA busy_timeout = 0;");
		database.exec("BEGIN EXCLUSIVE");
	} catch {
		database.close();
		return null;
	}
	let released = false;
	return {
		release() {
			if (released) {
				return;
			}
			released = true;
			try {
				database.exec("ROLLBACK");
			} catch {
				// The lock transaction may already be gone; closing the handle still releases it.
			}
			database.close();
		},
	};
}

export function readUserVersionFromDatabase(database: Database): number {
	const row = database.query("PRAGMA user_version;").get() as { user_version?: number } | null;
	return row?.user_version ?? 0;
}

export function readStoreVersion(path: string): number {
	if (!existsSync(path)) {
		return 0;
	}
	const database = new Database(path, { readonly: true });
	try {
		return readUserVersionFromDatabase(database);
	} finally {
		database.close();
	}
}

export function openStore(path: string, latestVersion: number, options?: OpenStoreOptions): Store {
	if (existsSync(path)) {
		const current = readStoreVersion(path);
		if (current > latestVersion) {
			throw new StoreStartupError(
				"schema_too_new",
				`schema_too_new: store version ${current} is newer than supported version ${latestVersion}`,
			);
		}
	}
	const sqlite = new Database(path, { create: true });
	const current = readUserVersionFromDatabase(sqlite);
	if (current > latestVersion) {
		sqlite.close();
		throw new StoreStartupError(
			"schema_too_new",
			`schema_too_new: store version ${current} is newer than supported version ${latestVersion}`,
		);
	}
	sqlite.exec("PRAGMA busy_timeout = 5000;");
	sqlite.exec("PRAGMA foreign_keys = ON;");
	sqlite.exec("PRAGMA synchronous = FULL;");
	sqlite.exec("PRAGMA journal_mode = WAL;");
	return {
		sqlite,
		db: drizzle(sqlite),
		path,
		...(options?.logger === undefined ? {} : { hookErrorLogger: options.logger }),
	};
}

export function closeStore(store: Store): void {
	store.sqlite.close();
}

export function validateMigrations(migrations: readonly Migration[]): void {
	let expected = 1;
	for (const migration of migrations) {
		if (!Number.isInteger(migration.version) || migration.version !== expected) {
			const detail =
				Number.isInteger(migration.version) && migration.version < expected
					? `duplicate or out-of-order version ${migration.version}`
					: `missing version ${expected}`;
			throw new StoreStartupError(
				"migration_gap",
				`migration_gap: expected version ${expected}, found ${String(migration.version)} (${detail})`,
			);
		}
		expected += 1;
	}
}

function removeLeftoverStagingFiles(backupsDir: string): void {
	if (!existsSync(backupsDir)) {
		return;
	}
	let entries: string[];
	try {
		entries = readdirSync(backupsDir);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.startsWith(".staging-")) {
			try {
				unlinkSync(join(backupsDir, entry));
			} catch {
				// A leftover staging file that cannot be removed must not be mistaken for a backup.
			}
		}
	}
}

function fsyncPath(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function backupStamp(now: () => Date): string {
	return now().toISOString().replaceAll(/[:.]/g, "-");
}

function writeVerifiedBackup(
	store: Store,
	profileDir: string,
	instanceId: string,
	fromVersion: number,
	now: () => Date,
): string {
	const backupsDir = join(profileDir, "backups");
	const stagedPath = join(backupsDir, `.staging-${instanceId}.sqlite`);
	try {
		mkdirSync(backupsDir, { recursive: true });
		if (existsSync(stagedPath)) {
			unlinkSync(stagedPath);
		}
		store.sqlite.exec(`VACUUM INTO '${stagedPath.replaceAll("'", "''")}';`);

		const verifier = new Database(stagedPath, { readonly: true });
		let integrity: unknown;
		let version: number;
		try {
			const integrityRow = verifier.query("PRAGMA integrity_check;").get() as {
				integrity_check?: unknown;
			} | null;
			integrity = integrityRow?.integrity_check;
			version = readUserVersionFromDatabase(verifier);
		} finally {
			verifier.close();
		}
		if (integrity !== "ok") {
			throw new Error("backup failed its integrity check");
		}
		if (version !== fromVersion) {
			throw new Error(
				`backup user_version ${version} does not match source user_version ${fromVersion}`,
			);
		}

		fsyncPath(stagedPath);
		const finalPath = join(
			backupsDir,
			`aurora-${backupStamp(now)}-v${fromVersion}.sqlite`,
		);
		renameSync(stagedPath, finalPath);
		fsyncPath(backupsDir);
		return finalPath;
	} catch (error) {
		try {
			if (existsSync(stagedPath)) {
				unlinkSync(stagedPath);
			}
		} catch {
			// Keep the original failure.
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new StoreStartupError("migration_failed", `migration_failed: backup failed: ${message}`);
	}
}

export function runMigrations(options: RunMigrationsOptions): MigrationOutcome {
	const { store, migrations, profileDir, instanceId } = options;
	const now = options.now ?? (() => new Date());
	validateMigrations(migrations);

	const backupsDir = join(profileDir, "backups");
	removeLeftoverStagingFiles(backupsDir);

	const fromVersion = readUserVersionFromDatabase(store.sqlite);
	const pending = migrations.filter((migration) => migration.version > fromVersion);
	if (pending.length === 0) {
		return {
			fromVersion,
			toVersion: fromVersion,
			applied: [],
			backupPath: null,
		};
	}

	const backupPath = writeVerifiedBackup(store, profileDir, instanceId, fromVersion, now);

	for (const migration of pending) {
		try {
			if (migration.foreignKeys === "off") {
				store.sqlite.exec("PRAGMA foreign_keys = OFF;");
				try {
					store.sqlite.exec("BEGIN IMMEDIATE;");
					try {
						for (const statement of migration.statements) {
							store.sqlite.exec(statement);
						}
						const violations = store.sqlite.query("PRAGMA foreign_key_check;").all();
						if (violations.length > 0) {
							throw new Error("foreign_key_check failed");
						}
						store.sqlite.exec(`PRAGMA user_version = ${migration.version};`);
						store.sqlite.exec("COMMIT;");
					} catch (error) {
						try {
							store.sqlite.exec("ROLLBACK;");
						} catch {
							// Nothing to roll back when the transaction never opened.
						}
						throw error;
					}
				} finally {
					store.sqlite.exec("PRAGMA foreign_keys = ON;");
				}
				continue;
			}
			const apply = store.sqlite.transaction(() => {
				for (const statement of migration.statements) {
					store.sqlite.exec(statement);
				}
				store.sqlite.exec(`PRAGMA user_version = ${migration.version};`);
			});
			apply();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new StoreStartupError(
				"migration_failed",
				`migration_failed: version ${migration.version} (${migration.name}) failed: ${message}`,
			);
		}
	}

	const toVersion = readUserVersionFromDatabase(store.sqlite);
	const lastVersion = pending[pending.length - 1]?.version;
	if (toVersion !== lastVersion) {
		throw new StoreStartupError(
			"migration_failed",
			`migration_failed: ended at version ${toVersion}, expected ${String(lastVersion)}`,
		);
	}

	return {
		fromVersion,
		toVersion,
		applied: pending.map((migration) => `v${migration.version}-${migration.name}`),
		backupPath,
	};
}

type ScopeState = {
	readonly afterCommit: TxHook[];
	readonly afterRollback: TxHook[];
	readonly pendingRollback: TxHook[];
};

const scopeStates = new WeakMap<TxScope, ScopeState>();

function isThenable(value: unknown): boolean {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function reportHookFailure(
	options: UnitOfWorkOptions | undefined,
	error: unknown,
	kind: "commit" | "rollback",
): void {
	if (options?.onHookError === undefined) {
		return;
	}
	const message = error instanceof Error ? error.message : String(error);
	const reported =
		kind === "commit" ? new Error(`after_commit_hook_failed: ${message}`) : error;
	try {
		options.onHookError(reported);
	} catch {
		// A failing reporter must not escape or replace the original outcome.
	}
}

function invokeHook(
	hook: TxHook,
	options: UnitOfWorkOptions | undefined,
	kind: "commit" | "rollback",
): void {
	try {
		const value = hook();
		if (isThenable(value)) {
			void Promise.resolve(value).catch((error: unknown) => {
				reportHookFailure(options, error, kind);
			});
		}
	} catch (error) {
		reportHookFailure(options, error, kind);
	}
}

function createScope(): { scope: TxScope; state: ScopeState } {
	const state: ScopeState = {
		afterCommit: [],
		afterRollback: [],
		pendingRollback: [],
	};
	const scope: TxScope = {
		db: null as unknown as DrizzleDb,
		afterCommit(callback) {
			state.afterCommit.push(callback);
		},
		afterRollback(callback) {
			state.afterRollback.push(callback);
		},
	};
	scopeStates.set(scope, state);
	return { scope, state };
}

export function runInSavepoint<T>(
	store: Store,
	fn: (tx: TxScope) => T,
	parent?: TxScope,
): T {
	const parentState = parent === undefined ? null : (scopeStates.get(parent) ?? null);
	const { scope, state } = createScope();
	Object.defineProperty(scope, "db", { value: store.db, enumerable: true });
	let result: T;
	try {
		const savepoint = store.sqlite.transaction(() => {
			const value = fn(scope);
			if (isThenable(value)) {
				throw new StoreStartupError(
					"tx_async",
					"tx_async: savepoint callback must be synchronous",
				);
			}
			return value;
		});
		result = savepoint();
	} catch (error) {
		state.afterCommit.length = 0;
		if (parentState !== null) {
			parentState.pendingRollback.push(...state.pendingRollback, ...state.afterRollback);
		}
		state.afterRollback.length = 0;
		state.pendingRollback.length = 0;
		throw error;
	}
	if (parentState !== null) {
		parentState.afterCommit.push(...state.afterCommit);
		parentState.afterRollback.push(...state.afterRollback);
		parentState.pendingRollback.push(...state.pendingRollback);
	}
	return result;
}

export function unitOfWork<T>(
	store: Store,
	fn: (tx: TxScope) => T,
	options?: UnitOfWorkOptions,
): T {
	const effectiveOptions: UnitOfWorkOptions | undefined =
		options?.onHookError !== undefined
			? options
			: store.hookErrorLogger !== undefined
				? {
						...options,
						onHookError(error: unknown): void {
							const message = error instanceof Error ? error.message : String(error);
							store.hookErrorLogger?.(`hook_failed: ${message}`);
						},
					}
				: options;
	const { scope, state } = createScope();
	Object.defineProperty(scope, "db", { value: store.db, enumerable: true });
	let result: T;
	try {
		const transaction = store.sqlite.transaction(() => {
			const value = fn(scope);
			if (isThenable(value)) {
				throw new StoreStartupError(
					"tx_async",
					"tx_async: unitOfWork callback must be synchronous",
				);
			}
			return value;
		});
		result = transaction();
	} catch (error) {
		state.afterCommit.length = 0;
		const rollbacks = [...state.pendingRollback.splice(0), ...state.afterRollback.splice(0)];
		state.pendingRollback.length = 0;
		state.afterRollback.length = 0;
		for (const callback of rollbacks) {
			invokeHook(callback, effectiveOptions, "rollback");
		}
		scopeStates.delete(scope);
		throw error;
	}
	const commits = state.afterCommit.splice(0);
	state.afterRollback.length = 0;
	const pendingRollbacks = state.pendingRollback.splice(0);
	scopeStates.delete(scope);
	for (const callback of commits) {
		invokeHook(callback, effectiveOptions, "commit");
	}
	for (const callback of pendingRollbacks) {
		invokeHook(callback, effectiveOptions, "rollback");
	}
	return result;
}
