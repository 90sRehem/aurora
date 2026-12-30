import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ThemeManifestSchema } from "@aurora/contracts";
import { resolveAuroraPaths } from "@aurora/runner";
import { OMARCHY_AURORA_TEMPLATE, readOmarchyManifest } from "../src/features/config";
import { testRoot } from "./support";

const RENDERER = "/usr/share/omarchy/bin/omarchy-theme-set-templates";
const OMARCHY_PATH = "/usr/share/omarchy";
const hasRenderer = existsSync(RENDERER);

function prepareHome(name: string, theme: string, shipped?: string): {
	home: string;
	nextTheme: string;
} {
	const home = join(testRoot(), name);
	const nextTheme = join(home, ".local", "state", "omarchy", "current", "next-theme");
	mkdirSync(nextTheme, { recursive: true });
	const colorsSource = join(OMARCHY_PATH, "themes", theme, "colors.toml");
	copyFileSync(colorsSource, join(nextTheme, "colors.toml"));
	const templateDir = join(home, ".config", "omarchy", "themed");
	mkdirSync(templateDir, { recursive: true });
	writeFileSync(join(templateDir, "aurora.json.tpl"), OMARCHY_AURORA_TEMPLATE, "utf8");
	if (shipped !== undefined) {
		writeFileSync(join(nextTheme, "aurora.json"), shipped, "utf8");
	}
	return { home, nextTheme };
}

function runRenderer(home: string): void {
	const result = spawnSync(RENDERER, [], {
		env: {
			...process.env,
			HOME: home,
			OMARCHY_PATH,
			PATH: `${OMARCHY_PATH}/bin:${process.env.PATH ?? ""}`,
		},
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(`renderer failed (${result.status}): ${result.stderr}`);
	}
}

function pathsForHome(home: string) {
	return resolveAuroraPaths({
		HOME: home,
		AURORA_CONFIG_DIR: join(home, ".config", "aurora"),
		AURORA_DATA_DIR: join(home, ".local", "share", "aurora"),
		AURORA_STATE_DIR: join(home, ".local", "state", "aurora"),
		AURORA_OMARCHY_STATE_DIR: join(home, ".local", "state", "omarchy"),
		AURORA_OMARCHY_CONFIG_DIR: join(home, ".config", "omarchy"),
	});
}

function validateRendered(home: string, nextTheme: string, expectedMode: "dark" | "light"): void {
	const rawText = readFileSync(join(nextTheme, "aurora.json"), "utf8");
	const raw = JSON.parse(rawText) as unknown;
	const schema = ThemeManifestSchema.safeParse(raw);
	expect(schema.success).toBe(true);
	if (schema.success) {
		expect(schema.data.mode).toBe(expectedMode);
	}
	renameSync(nextTheme, join(nextTheme, "..", "theme"));
	const manifest = readOmarchyManifest(pathsForHome(home));
	expect(manifest.kind).toBe("valid");
	if (manifest.kind === "valid") {
		expect(manifest.manifest.name).toBe("omarchy");
		expect(manifest.manifest.mode).toBe(expectedMode);
		for (const value of Object.values(manifest.manifest.palette)) {
			expect(value).toMatch(/^#[0-9a-f]{6}$/);
		}
	}
}

describe("real Omarchy renderer contract", () => {
	test.skipIf(!hasRenderer)(
		"renders the literal template for a dark theme and flexoki-light",
		() => {
			const dark = prepareHome("renderer-dark", "catppuccin");
			runRenderer(dark.home);
			validateRendered(dark.home, dark.nextTheme, "dark");

			const light = prepareHome("renderer-flexoki", "flexoki-light");
			runRenderer(light.home);
			validateRendered(light.home, light.nextTheme, "light");
		},
	);

	test.skipIf(!hasRenderer)(
		"skips the user template when the theme ships its own aurora.json",
		() => {
			const shipped = JSON.stringify({
				name: "shipped-theme",
				mode: "dark",
				palette: {
					bg: "#123456",
					bgAlt: "#111111",
					surface: "#222222",
					surfaceAlt: "#333333",
					border: "#444444",
					borderMuted: "#555555",
					fg: "#abcdef",
					fgMuted: "#666666",
					fgDim: "#777777",
					accent: "#888888",
					selectionBg: "#999999",
					selectionFg: "#aaaaaa",
					success: "#00aa00",
					warning: "#aaaa00",
					error: "#aa0000",
					info: "#0000aa",
					diffAdded: "#11aa11",
					diffRemoved: "#aa1111",
				},
			});
			const prepared = prepareHome("renderer-ships", "catppuccin", shipped);
			runRenderer(prepared.home);
			const rendered = readFileSync(join(prepared.nextTheme, "aurora.json"), "utf8");
			expect(rendered).toBe(shipped);
			renameSync(prepared.nextTheme, join(prepared.nextTheme, "..", "theme"));
			const manifest = readOmarchyManifest(pathsForHome(prepared.home));
			expect(manifest.kind).toBe("valid");
			if (manifest.kind === "valid") {
				expect(manifest.manifest.name).toBe("omarchy");
				expect(manifest.manifest.palette.bg).toBe("#123456");
			}
		},
	);
});
