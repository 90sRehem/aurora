import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
	ConfigView,
	ThemeManifest,
	ThemePalette,
	ThemeView,
} from "@aurora/contracts";
import { resolveAuroraPaths, type AuroraPaths } from "@aurora/runner";
import { resolveKeymap } from "@aurora/domain";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import {
	defaultSurfaceConfig,
	themePresets,
} from "../src/features/config";
import { testRoot } from "./support";
import { resolveTestPath, runCli } from "./support";

function makeManifest(overrides: Partial<ThemeManifest> = {}): ThemeManifest {
	const palette: ThemePalette = {
		bg: "#AABBCC",
		bgAlt: "#101112",
		surface: "#202122",
		surfaceAlt: "#303132",
		border: "#404142",
		borderMuted: "#505152",
		fg: "#FAFBFC",
		fgMuted: "#A0A1A2",
		fgDim: "#707172",
		accent: "#8090A0",
		selectionBg: "#B0B1B2",
		selectionFg: "#C0C1C2",
		success: "#00AA00",
		warning: "#AAAA00",
		error: "#AA0000",
		info: "#0000AA",
		diffAdded: "#11AA11",
		diffRemoved: "#AA1111",
	};
	const base: ThemeManifest = {
		name: "from-file",
		mode: "dark",
		palette,
	};
	return {
		...base,
		...overrides,
		palette: overrides.palette ?? palette,
	};
}

function writeConfig(paths: AuroraPaths, text: string): void {
	mkdirSync(paths.configDir, { recursive: true });
	writeFileSync(join(paths.configDir, "config.toml"), text, "utf8");
}

function writeOmarchyManifest(paths: AuroraPaths, manifest: unknown): void {
	const themeDir = join(paths.omarchyStateDir, "current", "theme");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(join(themeDir, "aurora.json"), JSON.stringify(manifest), "utf8");
}

function testPaths(extraEnv: Record<string, string | undefined> = {}): AuroraPaths {
	return resolveAuroraPaths({ ...process.env, ...extraEnv });
}

async function withConfigDaemon(
	setup: (paths: AuroraPaths) => void,
	run: (daemon: DaemonHandle, paths: AuroraPaths) => Promise<void>,
): Promise<void> {
	const paths = testPaths();
	setup(paths);
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		await run(daemon, paths);
	} finally {
		if (!daemon.stopping) {
			daemon.requestStop(true);
		}
		await daemon.whenStopped;
	}
}

async function getConfig(daemon: DaemonHandle): Promise<ConfigView> {
	const response = await fetch(`http://127.0.0.1:${daemon.port}/api/config`, {
		headers: { authorization: `Bearer ${daemon.token}` },
	});
	expect(response.status).toBe(200);
	return (await response.json()) as ConfigView;
}

async function getTheme(daemon: DaemonHandle): Promise<ThemeView> {
	const response = await fetch(`http://127.0.0.1:${daemon.port}/api/config/theme`, {
		headers: { authorization: `Bearer ${daemon.token}` },
	});
	expect(response.status).toBe(200);
	return (await response.json()) as ThemeView;
}

describe("config defaults and presets", () => {
	test("without config.toml or Omarchy the defaults are served and no file is created", async () => {
		await withConfigDaemon(
			() => {},
			async (daemon, paths) => {
				const theme = await getTheme(daemon);
				expect(theme).toEqual({
					activeTheme: "catppuccin-mocha",
					name: "catppuccin-mocha",
					source: "preset",
					mode: "dark",
					palette: themePresets["catppuccin-mocha"].manifest.palette,
					backgroundMode: "theme",
					error: null,
				});
				const config = await getConfig(daemon);
				expect(config.theme).toEqual(theme);
				expect(config.errors).toEqual([]);
				expect(config.background).toEqual({
					mode: "theme",
					resolved: "#1e1e2e",
					surfaces: defaultSurfaceConfig(),
				});
				expect(config.keymap).toEqual(resolveKeymap());
				expect(config.overrideActive).toBe(false);
				expect(config.revision).toBe(1);
				expect(existsSync(join(paths.configDir, "config.toml"))).toBe(false);
			},
		);
	});

	test("no config.toml with a valid aurora.json serves Omarchy lower-cased", async () => {
		await withConfigDaemon(
			(paths) => {
				writeOmarchyManifest(paths, makeManifest());
			},
			async (daemon) => {
				const theme = await getTheme(daemon);
				expect(theme.activeTheme).toBe("omarchy");
				expect(theme.source).toBe("omarchy");
				expect(theme.mode).toBe("dark");
				expect(theme.error).toBeNull();
				for (const value of Object.values(theme.palette)) {
					expect(value).toBe(value.toLowerCase());
					expect(value).toMatch(/^#[0-9a-f]{6}$/);
				}
				expect(theme.palette.bg).toBe("#aabbcc");
				const config = await getConfig(daemon);
				expect(config.errors).toEqual([]);
				expect(config.theme.source).toBe("omarchy");
			},
		);
	});

	test("each preset returns its upstream palette, mode and source metadata", async () => {
		for (const name of ["catppuccin-mocha", "catppuccin-latte", "kanagawa-wave"] as const) {
			await withConfigDaemon(
				(paths) => {
					writeConfig(paths, `theme = "${name}"\n`);
				},
				async (daemon) => {
					const theme = await getTheme(daemon);
					expect(theme.activeTheme).toBe(name);
					expect(theme.source).toBe("preset");
					expect(theme.error).toBeNull();
					expect(theme.palette).toEqual(themePresets[name].manifest.palette);
					for (const value of Object.values(theme.palette)) {
						expect(value).toMatch(/^#[0-9a-f]{6}$/);
					}
				},
			);
		}
		expect(themePresets["catppuccin-mocha"].manifest.mode).toBe("dark");
		expect(themePresets["catppuccin-latte"].manifest.mode).toBe("light");
		expect(themePresets["kanagawa-wave"].manifest.mode).toBe("dark");
		expect(themePresets["catppuccin-mocha"].manifest.palette.bg).toBe("#1e1e2e");
		expect(themePresets["catppuccin-mocha"].manifest.palette.fg).toBe("#cdd6f4");
		expect(themePresets["catppuccin-latte"].manifest.palette.bg).toBe("#eff1f5");
		expect(themePresets["kanagawa-wave"].manifest.palette.bg).toBe("#1f1f28");
		for (const preset of Object.values(themePresets)) {
			expect(preset.sourceUrl).toMatch(/^https:\/\/github\.com\//);
			expect(preset.commit).toMatch(/^[0-9a-f]{40}$/);
		}
	});

	test("the first snapshot is loaded before readiness", async () => {
		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, 'theme = "kanagawa-wave"\n');
			},
			async (daemon) => {
				const theme = await getTheme(daemon);
				expect(theme.activeTheme).toBe("kanagawa-wave");
				expect(theme.source).toBe("preset");
			},
		);
	});
});

describe("appearance and background", () => {
	test("hex background is lower-cased, off resolves null and theme resolves palette.bg", async () => {
		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, '[appearance]\nbackground = "#1A1B26"\n');
			},
			async (daemon, paths) => {
				const config = await getConfig(daemon);
				expect(config.background.mode).toBe("#1a1b26");
				expect(config.background.resolved).toBe("#1a1b26");
				expect(config.theme.backgroundMode).toBe("#1a1b26");
				const configPath = join(paths.configDir, "config.toml");
				expect(readFileSync(configPath, "utf8")).toBe('[appearance]\nbackground = "#1A1B26"\n');
			},
		);

		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, "[appearance]\nbackground = \"off\"\n");
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.background.mode).toBe("off");
				expect(config.background.resolved).toBeNull();
			},
		);

		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, '[appearance]\nbackground = "#fff"\n');
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.errors[0]).toMatchObject({
					code: "config_invalid",
					key: "appearance.background",
				});
				expect(config.background.mode).toBe("theme");
				expect(config.theme.error?.code).toBe("config_invalid");
			},
		);
	});

	test("reserved surface keys validate and return in background.surfaces", async () => {
		await withConfigDaemon(
			(paths) => {
				writeConfig(
					paths,
					[
						"[appearance.sidebar.left]",
						'background = "#AABBCC"',
						"visible = false",
						"width = 40",
						"[appearance.sidebar.right]",
						'background = ""',
						"[appearance.center]",
						'background = "off"',
						"[appearance.status_bar]",
						'background = "theme"',
					].join("\n"),
				);
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.errors).toEqual([]);
				expect(config.background.surfaces).toEqual({
					sidebar: {
						left: { background: "#aabbcc", visible: false, width: 40 },
						right: { background: "", visible: true, width: 42 },
					},
					center: { background: "off" },
					status_bar: { background: "theme" },
				});
			},
		);

		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, "[appearance.sidebar.left]\nwidth = 10\n");
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.errors[0]).toMatchObject({
					code: "config_invalid",
					key: "appearance.sidebar.left.width",
				});
				expect(config.background.surfaces).toEqual(defaultSurfaceConfig());
			},
		);
	});
});

describe("invalid config and keybindings", () => {
	test("TOML parse failures report line and column and keep defaults", async () => {
		await withConfigDaemon(
			(paths) => {
				writeConfig(paths, 'theme = "x"\n[appearance\nbackground = 1\n');
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.errors.length).toBe(1);
				const error = config.errors[0];
				expect(error?.code).toBe("config_invalid");
				expect(typeof error?.line).toBe("number");
				expect(typeof error?.column).toBe("number");
				expect(error?.message.length).toBeLessThanOrEqual(300);
				expect(config.theme.activeTheme).toBe("catppuccin-mocha");
				expect(config.theme.source).toBe("preset");
				expect(config.background.mode).toBe("theme");
				expect(config.keymap).toEqual(resolveKeymap());
			},
		);
	});

	test("validation failures name the dotted key and run defaults", async () => {
		const cases: Array<{ text: string; key: string }> = [
			{ text: 'theme = "dracula"\n', key: "theme" },
			{ text: "[appearence]\nbackground = \"off\"\n", key: "appearence" },
			{ text: "[appearance]\nextra = 1\n", key: "appearance.extra" },
			{ text: "unknown_top = 1\n", key: "unknown_top" },
		];
		for (const entry of cases) {
			await withConfigDaemon(
				(paths) => {
					writeConfig(paths, entry.text);
				},
				async (daemon) => {
					const config = await getConfig(daemon);
					expect(config.errors[0]).toMatchObject({
						code: "config_invalid",
						key: entry.key,
					});
					expect(config.theme.activeTheme).toBe("catppuccin-mocha");
					expect(config.background.mode).toBe("theme");
					expect(config.keymap).toEqual(resolveKeymap());
				},
			);
		}
	});

	test("valid keybindings apply and invalid ones fail with the dotted key", async () => {
		await withConfigDaemon(
			(paths) => {
				writeConfig(
					paths,
					[
						"[keybindings.global]",
						'command_bar = ["shift+ctrl+P"]',
						"quit = []",
						"[keybindings.chat]",
						'send = ["Ctrl+Enter"]',
					].join("\n"),
				);
			},
			async (daemon) => {
				const config = await getConfig(daemon);
				expect(config.errors).toEqual([]);
				expect(config.keymap.global?.command_bar).toEqual(["ctrl+shift+p"]);
				expect(config.keymap.global?.quit).toEqual([]);
				expect(config.keymap.global?.which_key).toEqual(["space"]);
				expect(config.keymap.chat?.send).toEqual(["ctrl+enter"]);
				expect(config.keymap.chat?.newline).toEqual(["shift+enter", "alt+enter"]);
				expect(config.keymap.approvals?.approve).toEqual(["a"]);
			},
		);

		const invalidCases: Array<{ text: string; key: string }> = [
			{ text: "[keybindings.nope]\nquit = [\"a\"]\n", key: "keybindings.nope" },
			{ text: "[keybindings.global]\nnope = [\"a\"]\n", key: "keybindings.global.nope" },
			{ text: "[keybindings.global]\nquit = [\"ctrl++\"]\n", key: "keybindings.global.quit" },
			{ text: '[keybindings.global]\nquit = ["N", "shift+n"]\n', key: "keybindings.global.quit" },
		];
		for (const entry of invalidCases) {
			await withConfigDaemon(
				(paths) => {
					writeConfig(paths, entry.text);
				},
				async (daemon) => {
					const config = await getConfig(daemon);
					expect(config.errors[0]).toMatchObject({
						code: "config_invalid",
						key: entry.key,
					});
					expect(config.keymap).toEqual(resolveKeymap());
				},
			);
		}
	});
});

describe("aurora config init", () => {
	test("creates an exclusive commented template and refuses an existing or dangling path", async () => {
		const configDir = join(testRoot(), "init-config");
		const env = { ...process.env, AURORA_CONFIG_DIR: configDir };
		const first = await runCli(["config", "init"], { env });
		expect(first.code).toBe(0);
		const configPath = join(configDir, "config.toml");
		expect(existsSync(configPath)).toBe(true);
		const content = readFileSync(configPath, "utf8");
		for (const phrase of [
			"theme =",
			"[appearance]",
			"background =",
			"sidebar.left",
			"sidebar.right",
			"appearance.center",
			"appearance.status_bar",
			"command_bar",
			"which_key",
			"open_source",
			"newline",
		]) {
			expect(content).toContain(phrase);
		}
		const second = await runCli(["config", "init"], { env });
		expect(second.code).toBe(1);
		expect(readFileSync(configPath, "utf8")).toBe(content);

		const danglingDir = join(testRoot(), "dangling-config");
		mkdirSync(danglingDir, { recursive: true });
		const danglingPath = join(danglingDir, "config.toml");
		const danglingTarget = join(danglingDir, "missing-target");
		symlinkSync(danglingTarget, danglingPath);
		const dangling = await runCli(["config", "init"], {
			env: { ...process.env, AURORA_CONFIG_DIR: danglingDir },
		});
		expect(dangling.code).toBe(1);
		expect(lstatSync(danglingPath).isSymbolicLink()).toBe(true);
		expect(existsSync(danglingTarget)).toBe(false);
	});

	test("resolveTestPath helper stays under the test root", () => {
		expect(resolveTestPath("x")).toBe(join(testRoot(), "x"));
	});
});
