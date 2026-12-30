import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { ensureProfileDir } from "../src/app/discovery";
import {
	closeStore,
	openStore,
	readStoreVersion,
	runMigrations,
	StoreStartupError,
	validateMigrations,
	type Migration,
} from "../src/shared/store";
import { daemonRoot, testRoot, waitFor } from "./support";

function fixtureMigrations(): Migration[] {
	return [
		{ version: 1, name: "one", statements: ["CREATE TABLE one (id TEXT PRIMARY KEY);"] },
		{ version: 2, name: "two", statements: ["CREATE TABLE two (id TEXT PRIMARY KEY);"] },
		{ version: 3, name: "three", statements: ["CREATE TABLE three (id TEXT PRIMARY KEY);"] },
	];
}

function fixedNow(): Date {
	return new Date("2026-12-29T12:00:00.000Z");
}

function tableNames(storePath: string): string[] {
	const database = new Database(storePath, { readonly: true });
	try {
		const rows = database
			.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';")
			.all() as Array<{ name: string }>;
		return rows.map((row) => row.name).toSorted();
	} finally {
		database.close();
	}
}

describe("AuroraPaths", () => {
	test("resolves defaults, XDG and AURORA_* in precedence order", () => {
		const root = testRoot();
		const home = join(root, "home");
		const defaults = resolveAuroraPaths({ HOME: home });
		expect(defaults.configDir).toBe(join(home, ".config", "aurora"));
		expect(defaults.dataDir).toBe(join(home, ".local", "share", "aurora"));
		expect(defaults.stateDir).toBe(join(home, ".local", "state", "aurora"));
		expect(defaults.omarchyStateDir).toBe(join(home, ".local", "state", "omarchy"));
		expect(defaults.omarchyConfigDir).toBe(join(home, ".config", "omarchy"));

		const xdg = resolveAuroraPaths({
			HOME: home,
			XDG_CONFIG_HOME: join(root, "xdg-config"),
			XDG_DATA_HOME: join(root, "xdg-data"),
			XDG_STATE_HOME: join(root, "xdg-state"),
		});
		expect(xdg.configDir).toBe(join(root, "xdg-config", "aurora"));
		expect(xdg.dataDir).toBe(join(root, "xdg-data", "aurora"));
		expect(xdg.stateDir).toBe(join(root, "xdg-state", "aurora"));
		expect(xdg.omarchyStateDir).toBe(join(root, "xdg-state", "omarchy"));
		expect(xdg.omarchyConfigDir).toBe(join(root, "xdg-config", "omarchy"));

		const explicit = resolveAuroraPaths({
			HOME: home,
			XDG_CONFIG_HOME: join(root, "xdg-config"),
			XDG_DATA_HOME: join(root, "xdg-data"),
			XDG_STATE_HOME: join(root, "xdg-state"),
			AURORA_CONFIG_DIR: join(root, "a-config"),
			AURORA_DATA_DIR: join(root, "a-data"),
			AURORA_STATE_DIR: join(root, "a-state"),
			AURORA_OMARCHY_STATE_DIR: join(root, "a-omarchy-state"),
			AURORA_OMARCHY_CONFIG_DIR: join(root, "a-omarchy-config"),
		});
		expect(explicit.configDir).toBe(join(root, "a-config"));
		expect(explicit.dataDir).toBe(join(root, "a-data"));
		expect(explicit.stateDir).toBe(join(root, "a-state"));
		expect(explicit.omarchyStateDir).toBe(join(root, "a-omarchy-state"));
		expect(explicit.omarchyConfigDir).toBe(join(root, "a-omarchy-config"));
	});

	test("profileDir is the realpath of dataDir through a symlink", () => {
		const root = testRoot();
		const realData = join(root, "real-data");
		mkdirSync(realData, { recursive: true });
		const linkData = join(root, "link-data");
		symlinkSync(realData, linkData);
		const paths = resolveAuroraPaths({ HOME: join(root, "home"), AURORA_DATA_DIR: linkData });
		expect(paths.profileDir).toBe(realpathSync(realData));
	});
});

describe("profile directory permissions", () => {
	test("creates and enforces mode 0700 on dataDir", () => {
		const dataDir = join(testRoot(), "private-profile");
		mkdirSync(dataDir, { recursive: true });
		chmodSync(dataDir, 0o755);
		const profileDir = ensureProfileDir(dataDir);
		expect(statSync(profileDir).mode & 0o777).toBe(0o700);
	});
});

describe("migration runner", () => {
	test("fresh store writes a verified v0 backup then applies every version", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const storePath = join(profileDir, "aurora.sqlite");
		const store = openStore(storePath, 3);
		const outcome = runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-1",
			now: fixedNow,
		});
		expect(outcome.fromVersion).toBe(0);
		expect(outcome.toVersion).toBe(3);
		expect(outcome.applied).toEqual(["v1-one", "v2-two", "v3-three"]);
		expect(outcome.backupPath).toBe(
			join(profileDir, "backups", "aurora-2026-12-29T12-00-00-000Z-v0.sqlite"),
		);
		expect(readStoreVersion(storePath)).toBe(3);
		expect(tableNames(storePath)).toEqual(["one", "three", "two"]);
		const backup = new Database(outcome.backupPath ?? "", { readonly: true });
		try {
			const integrity = backup.query("PRAGMA integrity_check;").get() as {
				integrity_check: string;
			};
			expect(integrity.integrity_check).toBe("ok");
			const version = backup.query("PRAGMA user_version;").get() as { user_version: number };
			expect(version.user_version).toBe(0);
		} finally {
			backup.close();
		}
		closeStore(store);
	});

	test("up-to-date store writes no backup and runs no statements", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const storePath = join(profileDir, "aurora.sqlite");
		let store = openStore(storePath, 3);
		runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-1",
			now: fixedNow,
		});
		closeStore(store);
		const backupsBefore = readdirSync(join(profileDir, "backups")).toSorted();
		store = openStore(storePath, 3);
		const outcome = runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-2",
			now: fixedNow,
		});
		expect(outcome.applied).toEqual([]);
		expect(outcome.backupPath).toBeNull();
		expect(readdirSync(join(profileDir, "backups")).toSorted()).toEqual(backupsBefore);
		closeStore(store);
	});

	test("backup failure stops before any migration statement", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		writeFileSync(join(profileDir, "backups"), "not a directory", "utf8");
		const storePath = join(profileDir, "aurora.sqlite");
		const store = openStore(storePath, 3);
		let caught: unknown;
		try {
			runMigrations({
				store,
				migrations: fixtureMigrations(),
				profileDir,
				instanceId: "inst-1",
				now: fixedNow,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(StoreStartupError);
		expect((caught as StoreStartupError).code).toBe("migration_failed");
		expect(readStoreVersion(storePath)).toBe(0);
		expect(tableNames(storePath)).toEqual([]);
		closeStore(store);
	});

	test("a failing version keeps user_version at the last committed version", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const storePath = join(profileDir, "aurora.sqlite");
		const migrations: Migration[] = [
			...fixtureMigrations().slice(0, 2),
			{
				version: 3,
				name: "broken",
				statements: [
					"CREATE TABLE three (id TEXT PRIMARY KEY);",
					"INSERT INTO missing_table (id) VALUES ('x');",
				],
			},
		];
		let store = openStore(storePath, 3);
		let caught: unknown;
		try {
			runMigrations({
				store,
				migrations,
				profileDir,
				instanceId: "inst-1",
				now: fixedNow,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(StoreStartupError);
		expect((caught as StoreStartupError).code).toBe("migration_failed");
		expect(readStoreVersion(storePath)).toBe(2);
		expect(tableNames(storePath)).toEqual(["one", "two"]);
		const backupsAfterFailure = readdirSync(join(profileDir, "backups")).toSorted();
		expect(backupsAfterFailure).toEqual(["aurora-2026-12-29T12-00-00-000Z-v0.sqlite"]);
		closeStore(store);

		store = openStore(storePath, 3);
		const outcome = runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-2",
			now: () => new Date("2026-12-29T12:05:00.000Z"),
		});
		expect(outcome.fromVersion).toBe(2);
		expect(outcome.applied).toEqual(["v3-three"]);
		expect(readdirSync(join(profileDir, "backups")).toSorted()).toEqual([
			"aurora-2026-12-29T12-00-00-000Z-v0.sqlite",
			"aurora-2026-12-29T12-05-00-000Z-v2.sqlite",
		]);
		closeStore(store);
	});

	test("a worker killed during VACUUM INTO leaves no published backup and the next run cleans staging", async () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const worker = spawn(
			process.execPath,
			[join(daemonRoot, "test/fixtures/s1-backup-worker.ts"), profileDir],
			{ stdio: "ignore" },
		);
		const backupsDir = join(profileDir, "backups");
		await waitFor(
			() =>
				existsSync(backupsDir) &&
				readdirSync(backupsDir).some((entry) => entry.startsWith(".staging-")),
			10000,
			1,
		);
		worker.kill("SIGKILL");
		await new Promise<void>((resolve) => worker.once("exit", () => resolve()));
		const interrupted = readdirSync(backupsDir);
		expect(interrupted.some((entry) => entry.startsWith("aurora-"))).toBe(false);
		expect(interrupted.some((entry) => entry.startsWith(".staging-"))).toBe(true);

		const store = openStore(join(profileDir, "aurora.sqlite"), 1);
		runMigrations({
			store,
			migrations: fixtureMigrations().slice(0, 1),
			profileDir,
			instanceId: "inst-after-kill",
			now: fixedNow,
		});
		const after = readdirSync(backupsDir).toSorted();
		expect(after).toEqual(["aurora-2026-12-29T12-00-00-000Z-v0.sqlite"]);
		expect(readStoreVersion(join(profileDir, "aurora.sqlite"))).toBe(1);
		closeStore(store);
	});

	test("leftover staging files are deleted and never used as backups", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(join(profileDir, "backups"), { recursive: true });
		writeFileSync(join(profileDir, "backups", ".staging-old.sqlite"), "junk", "utf8");
		const storePath = join(profileDir, "aurora.sqlite");
		const store = openStore(storePath, 3);
		runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-1",
			now: fixedNow,
		});
		const names = readdirSync(join(profileDir, "backups")).toSorted();
		expect(names).toEqual(["aurora-2026-12-29T12-00-00-000Z-v0.sqlite"]);
		closeStore(store);
	});

	test("a store newer than the composed migrations is refused before any write", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const storePath = join(profileDir, "aurora.sqlite");
		const store = openStore(storePath, 3);
		runMigrations({
			store,
			migrations: fixtureMigrations(),
			profileDir,
			instanceId: "inst-1",
			now: fixedNow,
		});
		closeStore(store);
		const raw = new Database(storePath);
		raw.exec("PRAGMA user_version = 4;");
		raw.close();
		const before = readFileSync(storePath);
		let caught: unknown;
		try {
			openStore(storePath, 3);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(StoreStartupError);
		expect((caught as StoreStartupError).code).toBe("schema_too_new");
		expect(readFileSync(storePath).equals(before)).toBe(true);
	});

	test("a non-contiguous migration list is refused, naming the gap", () => {
		let caught: unknown;
		try {
			validateMigrations([
				{ version: 1, name: "a", statements: [] },
				{ version: 2, name: "b", statements: [] },
				{ version: 4, name: "d", statements: [] },
			]);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(StoreStartupError);
		expect((caught as StoreStartupError).code).toBe("migration_gap");
		expect((caught as StoreStartupError).message).toContain("3");

		let duplicate: unknown;
		try {
			validateMigrations([
				{ version: 1, name: "a", statements: [] },
				{ version: 1, name: "b", statements: [] },
			]);
		} catch (error) {
			duplicate = error;
		}
		expect(duplicate).toBeInstanceOf(StoreStartupError);
		expect((duplicate as StoreStartupError).code).toBe("migration_gap");
	});

	test("a failure after first migration leaves a restore point and later run adds a v1 backup", () => {
		const profileDir = join(testRoot(), "profile");
		mkdirSync(profileDir, { recursive: true });
		const storePath = join(profileDir, "aurora.sqlite");
		const failing: Migration[] = [
			fixtureMigrations()[0] ?? { version: 1, name: "one", statements: [] },
			{ version: 2, name: "two", statements: ["NOT VALID SQL"] },
		];
		let store = openStore(storePath, 2);
		expect(() =>
			runMigrations({
				store,
				migrations: failing,
				profileDir,
				instanceId: "inst-1",
				now: fixedNow,
			}),
		).toThrow(StoreStartupError);
		expect(readStoreVersion(storePath)).toBe(1);
		closeStore(store);

		store = openStore(storePath, 2);
		runMigrations({
			store,
			migrations: fixtureMigrations().slice(0, 2),
			profileDir,
			instanceId: "inst-2",
			now: () => new Date("2026-12-29T13:00:00.000Z"),
		});
		const names = readdirSync(join(profileDir, "backups")).toSorted();
		expect(names).toEqual([
			"aurora-2026-12-29T12-00-00-000Z-v0.sqlite",
			"aurora-2026-12-29T13-00-00-000Z-v1.sqlite",
		]);
		closeStore(store);
		expect(existsSync(join(profileDir, "backups", ".staging-inst-1.sqlite"))).toBe(false);
		rmSync(join(profileDir, "backups"), { recursive: true, force: true });
	});
});
