import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { composedMigrations } from "../../src/app/compose";
import { adapterPaths, factClaims, infraPaths } from "../../src/app/fact-registry";
import { openStore, runMigrations } from "../../src/shared/store";
import { testRoot } from "../support";
import { checkEffectBoundary } from "./effect-boundary";
import { checkFactOwnership, collectTableSlices, type FactClaimLike } from "./fact-ownership";
import { checkImportDirection, checkReexportLeaks } from "./import-direction";
import { loadSourceTree, type SourceFile } from "./source-tree";
import { findTableReferences } from "./table-references";

const realSourceRoot = join(import.meta.dir, "../../src");
const fixturesRoot = join(import.meta.dir, "fixtures");

function realFiles(): readonly SourceFile[] {
	return loadSourceTree(realSourceRoot);
}

function fixtureFiles(name: string): readonly SourceFile[] {
	return loadSourceTree(join(fixturesRoot, name, "src"));
}

function migratedStoreTables(): readonly string[] {
	const profileDir = join(testRoot(), "boundary-store");
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({
		store,
		migrations: composedMigrations(),
		profileDir,
		instanceId: "boundary",
		now: () => new Date("2026-12-29T12:00:00.000Z"),
	});
	const rows = store.sqlite
		.query(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%';",
		)
		.all() as Array<{ name: string }>;
	const names = rows.map((row) => row.name).toSorted();
	store.sqlite.close();
	return names;
}

describe("import direction", () => {
	test("passes on the real source tree", () => {
		expect(checkImportDirection(realFiles())).toEqual([]);
		expect(checkReexportLeaks(realFiles())).toEqual([]);
	});

	test("fails an upward import naming file and rule", () => {
		const violations = checkImportDirection(fixtureFiles("upward-import"));
		const upward = violations.find((violation) => violation.file === "entities/project/leak.ts");
		expect(upward?.rule).toBe("upward-import");
	});

	test("fails a same-layer import between two slices", () => {
		const violations = checkImportDirection(fixtureFiles("same-layer-import"));
		const sameLayer = violations.find((violation) => violation.file === "features/x/a.ts");
		expect(sameLayer?.rule).toBe("same-layer-import");
		expect(sameLayer?.detail).toContain("features/y");
	});

	test("fails a deep import past another slice's index.ts", () => {
		const violations = checkImportDirection(fixtureFiles("cross-slice-internal-import"));
		const deep = violations.find((violation) => violation.file === "features/x/a.ts");
		expect(deep?.rule).toBe("slice-facade");
		expect(deep?.resolved).toBe("entities/project/repository.ts");
	});

	test("fails when shared imports an upper-layer slice", () => {
		const violations = checkImportDirection(fixtureFiles("shared-imports-slice"));
		const shared = violations.find((violation) => violation.file === "shared/leak.ts");
		expect(shared?.rule).toBe("shared-imports-slice");
	});

	test("fails a transitive re-export leak from a slice index", () => {
		const violations = checkReexportLeaks(fixtureFiles("reexport-leak"));
		const leak = violations.find((violation) => violation.file === "features/x/index.ts");
		expect(leak?.rule).toBe("reexport-leak");
		expect(leak?.resolved).toBe("entities/project/repository.ts");
	});
});

describe("fact ownership", () => {
	test("passes on the real source tree and its migrated store", () => {
		const storeTables = migratedStoreTables();
		expect(storeTables).toEqual([
			"approval_request",
			"auth_grant",
			"effect_audit",
			"grant_request",
			"project",
			"session",
			"session_entry",
			"session_turn",
			"theme_override",
		]);
		expect(
			checkFactOwnership({ files: realFiles(), claims: factClaims, storeTables }),
		).toEqual([]);
	});

	test("each claimed table is reached from its owner slice only", () => {
		const migrationPaths = new Set(
			factClaims.flatMap((claim) =>
				claim.writerPaths.filter((writerPath) => writerPath.endsWith("/migrations.ts")),
			),
		);
		const slices = collectTableSlices(
			findTableReferences(realFiles(), { exemptMigrationPaths: migrationPaths }),
		);
		for (const claim of factClaims) {
			for (const table of claim.tables) {
				expect(slices.get(table) ?? []).toEqual([claim.ownerSlice]);
			}
		}
	});

	test("fails a foreign raw SQL write", () => {
		const violations = checkFactOwnership({
			files: fixtureFiles("foreign-table-write"),
			claims: factClaims,
		});
		const foreign = violations.find((violation) => violation.file === "features/x/feature.ts");
		expect(foreign?.rule).toBe("foreign-table-write");
		expect(foreign?.table).toBe("project");
	});

	test("fails a migrations.ts outside the declared owner paths as a foreign write", () => {
		const files = fixtureFiles("migrations-name-evasion");
		const ownership = checkFactOwnership({ files, claims: factClaims });
		expect(
			ownership.some(
				(violation) =>
					violation.file === "features/x/migrations.ts" &&
					violation.rule === "foreign-table-write",
			),
		).toBe(true);
		const boundary = checkEffectBoundary({
			files,
			claims: factClaims,
			adapterPaths,
			infraPaths,
		});
		expect(
			boundary.some(
				(violation) =>
					violation.file === "features/x/migrations.ts" &&
					violation.rule === "missing-effect-context",
			),
		).toBe(true);
	});

	test("fails a foreign Drizzle write through an aliased handle", () => {
		const violations = checkFactOwnership({
			files: fixtureFiles("aliased-handle-write"),
			claims: factClaims,
		});
		const foreign = violations.find((violation) => violation.file === "features/x/feature.ts");
		expect(foreign?.rule).toBe("foreign-table-write");
		expect(foreign?.table).toBe("project");
	});

	test("passes when a table name only appears in comments and non-query strings", () => {
		const violations = checkFactOwnership({
			files: fixtureFiles("comment-mention"),
			claims: factClaims,
		});
		expect(violations).toEqual([]);
	});

	test("fails a migrated store table that no claim declares", () => {
		const violations = checkFactOwnership({
			files: [],
			claims: factClaims,
			storeTables: ["ghost_table"],
		});
		expect(violations.length).toBe(1);
		expect(violations[0]?.rule).toBe("unclaimed-table");
		expect(violations[0]?.file).toBe("<store>");
	});

	test("fails when two claims name one table", () => {
		const doubled: FactClaimLike[] = [
			...factClaims,
			{ id: "ghost", ownerSlice: "entities/project", tables: ["project"], writerPaths: [] },
		];
		const violations = checkFactOwnership({ files: [], claims: doubled });
		expect(violations.some((violation) => violation.rule === "duplicate-claim")).toBe(true);
	});
});

function checkFixture(name: string) {
	return checkEffectBoundary({
		files: fixtureFiles(name),
		claims: factClaims,
		adapterPaths,
		infraPaths,
	});
}

describe("effect boundary source checks", () => {

	test("passes on the real source tree", () => {
		expect(
			checkEffectBoundary({
				files: realFiles(),
				claims: factClaims,
				adapterPaths,
				infraPaths,
			}),
		).toEqual([]);
	});

	test("fails a raw sqlite import outside shared/store", () => {
		const violations = checkFixture("raw-handle-import");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/raw.ts" && violation.rule === "raw-db-import",
			),
		).toBe(true);
	});

	test("fails a raw handle reached outside app and writer paths", () => {
		const violations = checkEffectBoundary({
			files: [{ path: "features/x/reader.ts", text: "export const handle = store.sqlite;" }],
			claims: factClaims,
			adapterPaths,
			infraPaths,
		});
		expect(violations.some((violation) => violation.rule === "raw-handle-access")).toBe(true);
	});

	test("fails non-literal SQL outside shared/store", () => {
		const violations = checkFixture("dynamic-sql");
		expect(
			violations.some(
				(violation) =>
					violation.file === "entities/project/dynamic.ts" &&
					violation.rule === "dynamic-sql",
			),
		).toBe(true);
	});

	test("fails EffectContext and EffectPermit minting outside entities/authority", () => {
		const contextViolations = checkFixture("effect-context-forgery");
		expect(
			contextViolations.some(
				(violation) =>
					violation.file === "features/x/forge.ts" &&
					violation.rule === "effect-context-mint",
			),
		).toBe(true);
		const permitViolations = checkFixture("permit-forgery");
		expect(
			permitViolations.some(
				(violation) =>
					violation.file === "features/x/forge.ts" && violation.rule === "permit-mint",
			),
		).toBe(true);
	});

	test("fails a claimed-table write in a function without an EffectContext", () => {
		const violations = checkFixture("unrecorded-write");
		expect(
			violations.some(
				(violation) =>
					violation.file === "entities/project/repository.ts" &&
					violation.rule === "missing-effect-context",
			),
		).toBe(true);
	});

	test("fails a raw fs mutator outside adapter and infra paths", () => {
		const violations = checkFixture("raw-fs-write");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/fs-write.ts" && violation.rule === "raw-mutator",
			),
		).toBe(true);
	});

	test("fails openSync write flags without flagging read-only opens", () => {
		const violations = checkFixture("open-sync-write");
		const openWrite = violations.filter(
			(violation) =>
				violation.file === "features/x/open-write.ts" && violation.rule === "raw-mutator",
		);
		expect(openWrite.length).toBe(2);
		expect(openWrite.every((violation) => violation.detail.includes("openSync"))).toBe(true);
	});

	test("fails an aliased writeFileSync import", () => {
		const violations = checkFixture("aliased-fs-write");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/fs-alias.ts" &&
					violation.rule === "raw-mutator",
			),
		).toBe(true);
	});

	test("fails Bun.spawnSync outside adapter and infra paths", () => {
		const violations = checkFixture("bun-spawn");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/spawn.ts" && violation.rule === "raw-mutator",
			),
		).toBe(true);
	});

	test("fails an aliased createEffectPermit import outside entities/authority", () => {
		const violations = checkFixture("aliased-permit-mint");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/forge.ts" && violation.rule === "permit-mint",
			),
		).toBe(true);
	});

	test("fails earendil imports outside the named adapter files and forbidden subpaths", () => {
		const outside = checkFixture("earendil-outside-adapter");
		expect(
			outside.some(
				(violation) =>
					violation.file === "features/x/adapter.ts" &&
					violation.rule === "dependency-fence",
			),
		).toBe(true);
		const forbidden = checkFixture("coding-tools-import");
		expect(
			forbidden.some(
				(violation) =>
					violation.file === "features/x/tools.ts" &&
					violation.rule === "dependency-fence",
			),
		).toBe(true);
	});

	test("passes a raw fs mutator inside an infra path", () => {
		expect(checkFixture("raw-fs-allowed")).toEqual([]);
	});

	test("fails named and destructured value imports from bun with raw_mutator", () => {
		for (const name of [
			"bun-import-spawn",
			"bun-import-write",
			"bun-import-dollar",
			"bun-destructure-spawn",
		]) {
			const violations = checkFixture(name);
			expect(
				violations.some(
					(violation) =>
						violation.file.startsWith("features/x/") &&
						violation.rule === "raw-mutator",
				),
			).toBe(true);
		}
	});

	test("fails a mixed type and value bun:sqlite import", () => {
		const violations = checkFixture("bun-sqlite-mixed");
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/raw.ts" &&
					violation.rule === "raw-db-import",
			),
		).toBe(true);
	});

	test("passes an inline type-only import from bun", () => {
		const violations = checkFixture("bun-inline-type");
		expect(violations).toEqual([]);
	});

	test("fails bun aliases, bracket access, globalThis.Bun and require", () => {
		for (const name of [
			"bun-globalthis-spawn",
			"bun-alias-spawn",
			"bun-bracket-spawn",
			"bun-require-spawn",
		]) {
			const violations = checkFixture(name);
			expect(
				violations.some(
					(violation) =>
						violation.file.startsWith("features/x/") &&
						violation.rule === "raw-mutator",
				),
			).toBe(true);
		}
	});

	test("passes a type-only import from bun", () => {
		const violations = checkEffectBoundary({
			files: [
				{
					path: "features/x/types.ts",
					text: 'import type { Server } from "bun";\nexport type Holder = Server;',
				},
			],
			claims: factClaims,
			adapterPaths,
			infraPaths,
		});
		expect(violations).toEqual([]);
	});

	test("does not treat a fetch method or function declaration as a fetch call", () => {
		for (const text of [
			"export const handlers = { async fetch(request: Request) { return new Response(String(request)); } };",
			"export function fetch(input: string): string { return input; }",
		]) {
			const violations = checkEffectBoundary({
				files: [{ path: "features/x/handler.ts", text }],
				claims: factClaims,
				adapterPaths,
				infraPaths,
			});
			expect(violations.some((violation) => violation.rule === "raw-mutator")).toBe(false);
		}
	});

	test("fails a bare fetch call outside adapter and infra paths", () => {
		const violations = checkEffectBoundary({
			files: [
				{
					path: "features/x/client.ts",
					text: 'export async function load() { return fetch("http://example.com"); }',
				},
			],
			claims: factClaims,
			adapterPaths,
			infraPaths,
		});
		expect(
			violations.some(
				(violation) =>
					violation.file === "features/x/client.ts" && violation.rule === "raw-mutator",
			),
		).toBe(true);
	});

	test("fails a raw mutator next to an exempt file", () => {
		const violations = checkFixture("exempt-dir-sibling");
		expect(
			violations.some(
				(violation) =>
					violation.file === "shared/adapters/evil.ts" &&
					violation.rule === "raw-mutator",
			),
		).toBe(true);
	});

	test("every effect boundary fixture produces its expected rule", () => {
		expect(checkFixture("raw-handle-import").length).toBeGreaterThan(0);
		expect(checkFixture("dynamic-sql").length).toBeGreaterThan(0);
		expect(checkFixture("effect-context-forgery").length).toBeGreaterThan(0);
		expect(checkFixture("permit-forgery").length).toBeGreaterThan(0);
		expect(checkFixture("unrecorded-write").length).toBeGreaterThan(0);
		expect(checkFixture("raw-fs-write").length).toBeGreaterThan(0);
		expect(checkFixture("open-sync-write").length).toBeGreaterThan(0);
		expect(checkFixture("aliased-fs-write").length).toBeGreaterThan(0);
		expect(checkFixture("bun-spawn").length).toBeGreaterThan(0);
		expect(checkFixture("aliased-permit-mint").length).toBeGreaterThan(0);
		expect(checkFixture("bun-import-spawn").length).toBeGreaterThan(0);
		expect(checkFixture("bun-import-write").length).toBeGreaterThan(0);
		expect(checkFixture("bun-import-dollar").length).toBeGreaterThan(0);
		expect(checkFixture("bun-destructure-spawn").length).toBeGreaterThan(0);
		expect(checkFixture("exempt-dir-sibling").length).toBeGreaterThan(0);
		expect(checkFixture("earendil-outside-adapter").length).toBeGreaterThan(0);
		expect(checkFixture("coding-tools-import").length).toBeGreaterThan(0);
		expect(checkFixture("bun-sqlite-mixed").length).toBeGreaterThan(0);
		expect(checkFixture("migrations-name-evasion").length).toBeGreaterThan(0);
	});
});
