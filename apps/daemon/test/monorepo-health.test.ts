import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "bun:test";

const repoRoot = resolve(import.meta.dir, "../../..");

function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function readText(path: string): string {
	return readFileSync(path, "utf8");
}

function workspaceNames(): string[] {
	const names: string[] = [];
	for (const group of ["apps", "packages"]) {
		const groupPath = join(repoRoot, group);
		for (const entry of readdirSync(groupPath)) {
			if (statSync(join(groupPath, entry)).isDirectory()) {
				names.push(`${group}/${entry}`);
			}
		}
	}
	return names.toSorted();
}

describe("monorepo health", () => {
	test("root configuration files exist and declare the required toolchain", () => {
		for (const file of [
			"package.json",
			"turbo.json",
			"tsconfig.base.json",
			".oxlintrc.json",
			".oxfmtrc.json",
			"AGENTS.md",
			"docs/adr/README.md",
		]) {
			expect(existsSync(join(repoRoot, file))).toBe(true);
		}

		const root = readJson(join(repoRoot, "package.json"));
		expect(root.workspaces).toEqual(["apps/*", "packages/*"]);
		const scripts = root.scripts as Record<string, string>;
		for (const name of ["typecheck", "lint", "test"]) {
			expect(scripts[name]).toContain("TURBO_TELEMETRY_DISABLED=1");
			expect(scripts[name]).toContain("--concurrency=1");
		}
		const devDependencies = root.devDependencies as Record<string, string>;
		for (const name of ["turbo", "typescript", "oxlint", "oxfmt"]) {
			expect(devDependencies[name]).toBeDefined();
		}
	});

	test("workspaces match the planned layout and each has a valid scaffold", () => {
		expect(workspaceNames()).toEqual([
			"apps/daemon",
			"apps/tui",
			"packages/contracts",
			"packages/domain",
			"packages/runner",
		]);
		for (const name of workspaceNames()) {
			const dir = join(repoRoot, name);
			expect(existsSync(join(dir, "package.json"))).toBe(true);
			expect(existsSync(join(dir, "tsconfig.json"))).toBe(true);
			expect(existsSync(join(dir, "src/index.ts"))).toBe(true);
			const manifest = readJson(join(dir, "package.json"));
			const scripts = manifest.scripts as Record<string, string>;
			for (const script of ["typecheck", "lint", "test"]) {
				expect(scripts[script]).toBeDefined();
			}
		}
	});

	test("FSD layers are present where expected and pages stay absent", () => {
		const daemonLayers = ["app", "features", "entities", "shared"];
		const tuiLayers = ["app", "widgets", "features", "entities", "shared"];
		for (const layer of daemonLayers) {
			expect(existsSync(join(repoRoot, "apps/daemon/src", layer, "index.ts"))).toBe(true);
		}
		for (const layer of tuiLayers) {
			expect(existsSync(join(repoRoot, "apps/tui/src", layer, "index.ts"))).toBe(true);
		}
		expect(existsSync(join(repoRoot, "apps/daemon/src/pages"))).toBe(false);
		expect(existsSync(join(repoRoot, "apps/tui/src/pages"))).toBe(false);
	});

	test("AGENTS.md documents FSD, hygiene, and daemon invariants", () => {
		const agents = readText(join(repoRoot, "AGENTS.md"));
		for (const phrase of [
			"Feature-Sliced Design",
			"apps/daemon",
			"apps/tui",
			"apps/mobile",
			"index.ts",
			"kebab-case",
			"ThemeManifest",
			"useEffect",
			"FactRegistry",
			"EffectBoundary",
			"AuthGrant",
			"ProviderExecutor",
			"ApprovalQueue",
			"--concurrency=1",
		]) {
			expect(agents).toContain(phrase);
		}
	});
});
