import { describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ConfigView, ThemeManifest, ThemePalette, ThemeView } from "@aurora/contracts";
import { resolveAuroraPaths, type AuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { OMARCHY_AURORA_TEMPLATE } from "../src/features/config";
import { testRoot, waitFor } from "./support";
import { runCli } from "./support";

function paletteFor(bg: string, fg = "#cba6f7"): ThemePalette {
	return {
		bg,
		bgAlt: "#111111",
		surface: "#222222",
		surfaceAlt: "#333333",
		border: "#444444",
		borderMuted: "#555555",
		fg,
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
	};
}

function manifestFor(bg: string, options: { mode?: "dark" | "light"; name?: string; fg?: string } = {}): ThemeManifest {
	return {
		name: options.name ?? "from-omarchy",
		mode: options.mode ?? "dark",
		palette: paletteFor(bg, options.fg),
	};
}

function labeledPaths(label: string): AuroraPaths {
	const base = join(testRoot(), "s7", label);
	return resolveAuroraPaths({
		...process.env,
		AURORA_CONFIG_DIR: join(base, "config"),
		AURORA_DATA_DIR: join(base, "data"),
		AURORA_STATE_DIR: join(base, "state"),
		AURORA_OMARCHY_STATE_DIR: join(base, "omarchy-state"),
		AURORA_OMARCHY_CONFIG_DIR: join(base, "omarchy-config"),
	});
}

function writeConfig(paths: AuroraPaths, text: string): string {
	mkdirSync(paths.configDir, { recursive: true });
	const path = join(paths.configDir, "config.toml");
	writeFileSync(path, text, "utf8");
	return path;
}

function writeOmarchyDirect(paths: AuroraPaths, manifest: unknown): string {
	const themeDir = join(paths.omarchyStateDir, "current", "theme");
	mkdirSync(themeDir, { recursive: true });
	writeFileSync(join(themeDir, "aurora.json"), JSON.stringify(manifest), "utf8");
	return themeDir;
}

function swapOmarchy(paths: AuroraPaths, manifest: unknown): void {
	const currentDir = join(paths.omarchyStateDir, "current");
	const nextDir = join(currentDir, "next-theme");
	mkdirSync(nextDir, { recursive: true });
	writeFileSync(join(nextDir, "aurora.json"), JSON.stringify(manifest), "utf8");
	rmSync(join(currentDir, "theme"), { recursive: true, force: true });
	renameSync(nextDir, join(currentDir, "theme"));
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

async function withDaemonAt(
	paths: AuroraPaths,
	run: (daemon: DaemonHandle) => Promise<void>,
): Promise<void> {
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		await run(daemon);
	} finally {
		if (!daemon.stopping) {
			daemon.requestStop(true);
		}
		await daemon.whenStopped;
	}
}

describe("Omarchy live palette", () => {
	test("swaps repaint within 1000 ms for explicit and implicit Omarchy with config.toml untouched", async () => {
		for (const mode of ["explicit", "implicit"] as const) {
			const paths = labeledPaths(`swap-${mode}`);
			const configPath =
				mode === "explicit"
					? writeConfig(paths, 'theme = "omarchy"\n')
					: writeConfig(paths, '[keybindings.global]\ncommand_bar = ["ctrl+k"]\n');
			const beforeBytes = readFileSync(configPath);
			writeOmarchyDirect(paths, manifestFor("#112233"));
			await withDaemonAt(paths, async (daemon) => {
				const initial = await getTheme(daemon);
				expect(initial.activeTheme).toBe("omarchy");
				expect(initial.source).toBe("omarchy");
				expect(initial.palette.bg).toBe("#112233");
				expect(initial.error).toBeNull();

				const firstStart = Date.now();
				swapOmarchy(paths, manifestFor("#223344"));
				await waitFor(
					async () => (await getTheme(daemon)).palette.bg === "#223344",
					1000,
					10,
				);
				expect(Date.now() - firstStart).toBeLessThan(1000);
				expect(readFileSync(configPath).equals(beforeBytes)).toBe(true);

				swapOmarchy(paths, manifestFor("#334455"));
				await waitFor(
					async () => (await getTheme(daemon)).palette.bg === "#334455",
					1000,
					10,
				);
				const afterSwap = await getTheme(daemon);
				expect(afterSwap.activeTheme).toBe("omarchy");
				expect(afterSwap.source).toBe("omarchy");
				expect(afterSwap.error).toBeNull();
				expect(readFileSync(configPath).equals(beforeBytes)).toBe(true);
			});
		}
	});

	test("a 0-byte config.toml still follows Omarchy swaps", async () => {
		const paths = labeledPaths("empty-config-swap");
		writeConfig(paths, "");
		writeOmarchyDirect(paths, manifestFor("#112233"));
		await withDaemonAt(paths, async (daemon) => {
			const initial = await getTheme(daemon);
			expect(initial.activeTheme).toBe("omarchy");
			expect(initial.palette.bg).toBe("#112233");
			swapOmarchy(paths, manifestFor("#223344"));
			await waitFor(
				async () => (await getTheme(daemon)).palette.bg === "#223344",
				1000,
				10,
			);
			expect((await getTheme(daemon)).activeTheme).toBe("omarchy");
		});
	});

	test("missing and invalid files keep the last valid palette; explicit reports and implicit stays quiet", async () => {
		for (const mode of ["explicit", "implicit"] as const) {
			const paths = labeledPaths(`invalid-${mode}`);
			if (mode === "explicit") {
				writeConfig(paths, 'theme = "omarchy"\n');
			}
			const themeDir = writeOmarchyDirect(paths, manifestFor("#112233"));
			const manifestPath = join(themeDir, "aurora.json");
			await withDaemonAt(paths, async (daemon) => {
				expect((await getTheme(daemon)).palette.bg).toBe("#112233");

				unlinkSync(manifestPath);
				if (mode === "explicit") {
					await waitFor(
						async () =>
							(await getTheme(daemon)).error?.code === "omarchy_template_missing",
						1000,
						10,
					);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				const missing = await getTheme(daemon);
				expect(missing.activeTheme).toBe("omarchy");
				expect(missing.source).toBe("omarchy");
				expect(missing.palette.bg).toBe("#112233");
				expect(missing.error?.code ?? null).toBe(
					mode === "explicit" ? "omarchy_template_missing" : null,
				);

				writeFileSync(manifestPath, "{not json", "utf8");
				if (mode === "explicit") {
					await waitFor(
						async () =>
							(await getTheme(daemon)).error?.code === "omarchy_theme_invalid",
						1000,
						10,
					);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				const invalidJson = await getTheme(daemon);
				expect(invalidJson.palette.bg).toBe("#112233");
				expect(invalidJson.error?.code ?? null).toBe(
					mode === "explicit" ? "omarchy_theme_invalid" : null,
				);

				writeFileSync(
					manifestPath,
					JSON.stringify({
						...manifestFor("#445566"),
						palette: { ...paletteFor("#445566"), bg: "{{ nope_var }}" },
					}),
					"utf8",
				);
				if (mode === "explicit") {
					await waitFor(
						async () =>
							(await getTheme(daemon)).error?.code === "omarchy_theme_invalid",
						1000,
						10,
					);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				const unresolved = await getTheme(daemon);
				expect(unresolved.palette.bg).toBe("#112233");
				expect(unresolved.error?.code ?? null).toBe(
					mode === "explicit" ? "omarchy_theme_invalid" : null,
				);

				rmSync(manifestPath, { force: true });
				mkdirSync(manifestPath);
				if (mode === "explicit") {
					await waitFor(
						async () =>
							(await getTheme(daemon)).error?.code === "omarchy_theme_invalid",
						1000,
						10,
					);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				const notRegular = await getTheme(daemon);
				expect(notRegular.palette.bg).toBe("#112233");
				expect(notRegular.error?.code ?? null).toBe(
					mode === "explicit" ? "omarchy_theme_invalid" : null,
				);
				rmSync(manifestPath, { recursive: true, force: true });

				writeFileSync(
					manifestPath,
					`{"name":"${"a".repeat(70000)}","mode":"dark","palette":${JSON.stringify(paletteFor("#778899"))}}`,
					"utf8",
				);
				if (mode === "explicit") {
					await waitFor(
						async () =>
							(await getTheme(daemon)).error?.code === "omarchy_theme_invalid",
						1000,
						10,
					);
				} else {
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				const tooLarge = await getTheme(daemon);
				expect(tooLarge.palette.bg).toBe("#112233");
				expect(tooLarge.error?.code ?? null).toBe(
					mode === "explicit" ? "omarchy_theme_invalid" : null,
				);

				writeFileSync(
					manifestPath,
					JSON.stringify({
						...manifestFor("#AABBCC"),
						palette: {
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
						},
					}),
					"utf8",
				);
				await waitFor(
					async () => (await getTheme(daemon)).palette.bg === "#aabbcc",
					1000,
					10,
				);
				const upper = await getTheme(daemon);
				expect(upper.error).toBeNull();
				for (const value of Object.values(upper.palette)) {
					expect(value).toMatch(/^#[0-9a-f]{6}$/);
				}

				writeFileSync(
					manifestPath,
					JSON.stringify(manifestFor("#556677", { name: "evil\u001b[31mname" })),
					"utf8",
				);
				await waitFor(
					async () => (await getTheme(daemon)).palette.bg === "#556677",
					1000,
					10,
				);
				const escaped = await getTheme(daemon);
				expect(escaped.activeTheme).toBe("omarchy");
				expect(JSON.stringify(escaped)).not.toContain("evil");
				expect(JSON.stringify(escaped)).not.toContain("\u001b");
			});
		}
	});

	test("no valid Omarchy manifest ever: implicit serves preset mocha and explicit serves fallback with the right error", async () => {
		const implicitPaths = labeledPaths("never-implicit");
		await withDaemonAt(implicitPaths, async (daemon) => {
			const theme = await getTheme(daemon);
			expect(theme.activeTheme).toBe("catppuccin-mocha");
			expect(theme.source).toBe("preset");
			expect(theme.error).toBeNull();
			expect((await getConfig(daemon)).errors).toEqual([]);
		});

		const unavailablePaths = labeledPaths("never-unavailable");
		writeConfig(unavailablePaths, 'theme = "omarchy"\n');
		await withDaemonAt(unavailablePaths, async (daemon) => {
			const theme = await getTheme(daemon);
			expect(theme.activeTheme).toBe("catppuccin-mocha");
			expect(theme.source).toBe("fallback");
			expect(theme.error?.code).toBe("omarchy_theme_unavailable");
			expect(theme.mode).toBe("dark");
		});

		const missingPaths = labeledPaths("never-missing-file");
		writeConfig(missingPaths, 'theme = "omarchy"\n');
		mkdirSync(join(missingPaths.omarchyStateDir, "current"), { recursive: true });
		await withDaemonAt(missingPaths, async (daemon) => {
			const theme = await getTheme(daemon);
			expect(theme.source).toBe("fallback");
			expect(theme.error?.code).toBe("omarchy_template_missing");
		});

		const invalidPaths = labeledPaths("never-invalid");
		writeConfig(invalidPaths, 'theme = "omarchy"\n');
		const themeDir = join(invalidPaths.omarchyStateDir, "current", "theme");
		mkdirSync(themeDir, { recursive: true });
		writeFileSync(join(themeDir, "aurora.json"), "{oops", "utf8");
		await withDaemonAt(invalidPaths, async (daemon) => {
			const theme = await getTheme(daemon);
			expect(theme.source).toBe("fallback");
			expect(theme.error?.code).toBe("omarchy_theme_invalid");
		});

		const implicitInvalidPaths = labeledPaths("never-implicit-invalid");
		const implicitThemeDir = join(implicitInvalidPaths.omarchyStateDir, "current", "theme");
		mkdirSync(implicitThemeDir, { recursive: true });
		writeFileSync(join(implicitThemeDir, "aurora.json"), "{oops", "utf8");
		await withDaemonAt(implicitInvalidPaths, async (daemon) => {
			const theme = await getTheme(daemon);
			expect(theme.activeTheme).toBe("catppuccin-mocha");
			expect(theme.source).toBe("preset");
			expect(theme.error).toBeNull();
		});
	});

	test("simultaneous errors are listed in priority order with config_invalid first", async () => {
		const paths = labeledPaths("priority");
		const configPath = writeConfig(paths, 'theme = "omarchy"\n');
		const themeDir = writeOmarchyDirect(paths, manifestFor("#112233"));
		const manifestPath = join(themeDir, "aurora.json");
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).error).toBeNull();
			writeFileSync(manifestPath, "{broken", "utf8");
			await waitFor(
				async () => (await getTheme(daemon)).error?.code === "omarchy_theme_invalid",
				1000,
				10,
			);
			expect((await getTheme(daemon)).palette.bg).toBe("#112233");

			writeFileSync(configPath, "theme =\\n", "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors.length === 2,
				1000,
				10,
			);
			const combined = await getConfig(daemon);
			expect(combined.errors.map((error) => error.code)).toEqual([
				"config_invalid",
				"omarchy_theme_invalid",
			]);
			expect(combined.theme.error?.code).toBe("config_invalid");
			expect(combined.theme.palette.bg).toBe("#112233");

			writeFileSync(configPath, 'theme = "omarchy"\n', "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors.length === 1,
				1000,
				10,
			);
			const omarchyOnly = await getConfig(daemon);
			expect(omarchyOnly.errors.map((error) => error.code)).toEqual([
				"omarchy_theme_invalid",
			]);
			expect(omarchyOnly.theme.error?.code).toBe("omarchy_theme_invalid");
		});
	});

	test("a preset ignores Omarchy swaps", async () => {
		const paths = labeledPaths("preset-ignore");
		writeConfig(paths, 'theme = "kanagawa-wave"\n');
		writeOmarchyDirect(paths, manifestFor("#112233"));
		await withDaemonAt(paths, async (daemon) => {
			const initial = await getTheme(daemon);
			expect(initial.activeTheme).toBe("kanagawa-wave");
			const palette = initial.palette;
			swapOmarchy(paths, manifestFor("#223344"));
			await new Promise((resolve) => setTimeout(resolve, 300));
			const after = await getTheme(daemon);
			expect(after.activeTheme).toBe("kanagawa-wave");
			expect(after.source).toBe("preset");
			expect(after.palette).toEqual(palette);
			expect(after.error).toBeNull();
		});
	});

	test("current/ is picked up when it appears and the inner theme watch is renewed after swaps", async () => {
		const paths = labeledPaths("appearing-current");
		writeConfig(paths, 'theme = "omarchy"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).error?.code).toBe("omarchy_theme_unavailable");
			const currentDir = join(paths.omarchyStateDir, "current");
			mkdirSync(currentDir, { recursive: true });
			mkdirSync(join(currentDir, "theme"), { recursive: true });
			writeFileSync(
				join(currentDir, "theme", "aurora.json"),
				JSON.stringify(manifestFor("#112233")),
				"utf8",
			);
			await waitFor(
				async () => {
					const theme = await getTheme(daemon);
					return theme.activeTheme === "omarchy" && theme.palette.bg === "#112233";
				},
				3000,
				10,
			);
			expect((await getTheme(daemon)).error).toBeNull();

			swapOmarchy(paths, manifestFor("#223344"));
			await waitFor(
				async () => (await getTheme(daemon)).palette.bg === "#223344",
				1000,
				10,
			);
			writeFileSync(
				join(currentDir, "theme", "aurora.json"),
				JSON.stringify(manifestFor("#334455")),
				"utf8",
			);
			await waitFor(
				async () => (await getTheme(daemon)).palette.bg === "#334455",
				1000,
				10,
			);
		});

		const themePaths = labeledPaths("appearing-theme-dir");
		writeConfig(themePaths, 'theme = "omarchy"\n');
		mkdirSync(join(themePaths.omarchyStateDir, "current"), { recursive: true });
		await withDaemonAt(themePaths, async (daemon) => {
			expect((await getTheme(daemon)).error?.code).toBe("omarchy_template_missing");
			const themeDir = join(themePaths.omarchyStateDir, "current", "theme");
			mkdirSync(themeDir, { recursive: true });
			writeFileSync(
				join(themeDir, "aurora.json"),
				JSON.stringify(manifestFor("#445566")),
				"utf8",
			);
			await waitFor(
				async () => (await getTheme(daemon)).palette.bg === "#445566",
				3000,
				10,
			);
		});
	});
});

describe("aurora theme install-omarchy", () => {
	test("creates exclusively, prints the refresh hint, and only replaces regular files with --force", async () => {
		const omarchyConfigDir = join(testRoot(), "install-omarchy");
		const env = { ...process.env, AURORA_OMARCHY_CONFIG_DIR: omarchyConfigDir };
		const target = join(omarchyConfigDir, "themed", "aurora.json.tpl");

		const first = await runCli(["theme", "install-omarchy"], { env });
		expect(first.code).toBe(0);
		expect(first.stdout).toContain("omarchy-theme-refresh");
		expect(readFileSync(target, "utf8")).toBe(OMARCHY_AURORA_TEMPLATE);
		expect(OMARCHY_AURORA_TEMPLATE).toContain('"mode": "{{ mode }}"');
		expect(OMARCHY_AURORA_TEMPLATE).toContain('"bgAlt": "{{ mix background foreground 4% }}"');

		const second = await runCli(["theme", "install-omarchy"], { env });
		expect(second.code).toBe(1);
		expect(readFileSync(target, "utf8")).toBe(OMARCHY_AURORA_TEMPLATE);

		writeFileSync(target, "custom bytes", "utf8");
		const forced = await runCli(["theme", "install-omarchy", "--force"], { env });
		expect(forced.code).toBe(0);
		expect(forced.stdout).toContain("omarchy-theme-refresh");
		expect(readFileSync(target, "utf8")).toBe(OMARCHY_AURORA_TEMPLATE);

		const elsewhere = join(testRoot(), "template-target.txt");
		writeFileSync(elsewhere, "keep", "utf8");
		unlinkSync(target);
		symlinkSync(elsewhere, target);
		const forcedSymlink = await runCli(["theme", "install-omarchy", "--force"], { env });
		expect(forcedSymlink.code).toBe(1);
		expect(lstatSync(target).isSymbolicLink()).toBe(true);
		expect(readFileSync(elsewhere, "utf8")).toBe("keep");

		unlinkSync(target);
		mkdirSync(target);
		const forcedDirectory = await runCli(["theme", "install-omarchy", "--force"], { env });
		expect(forcedDirectory.code).toBe(1);
		expect(lstatSync(target).isDirectory()).toBe(true);
		expect(existsSync(join(omarchyConfigDir, "themed"))).toBe(true);
	});
});
