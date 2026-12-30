import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ConfigView, ThemeView } from "@aurora/contracts";
import { resolveAuroraPaths, type AuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import {
	createConfigService,
	type CreateWatcher,
	type WatcherHandlers,
} from "../src/features/config";
import { testRoot, waitFor } from "./support";

function pathsFor(overrides: Record<string, string | undefined> = {}): AuroraPaths {
	return resolveAuroraPaths({ ...process.env, ...overrides });
}

function writeConfigFile(paths: AuroraPaths, text: string): string {
	mkdirSync(paths.configDir, { recursive: true });
	const configPath = join(paths.configDir, "config.toml");
	writeFileSync(configPath, text, "utf8");
	return configPath;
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

async function waitForTheme(daemon: DaemonHandle, activeTheme: string, timeoutMs = 1000): Promise<void> {
	await waitFor(
		async () => (await getTheme(daemon)).activeTheme === activeTheme,
		timeoutMs,
		15,
	);
}

describe("live config reload", () => {
	test("in-place, temp+rename and later in-place saves apply within 1000 ms", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "reload-basic") });
		const configPath = writeConfigFile(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");

			const started = Date.now();
			writeFileSync(configPath, 'theme = "kanagawa-wave"\n', "utf8");
			await waitForTheme(daemon, "kanagawa-wave", 1000);
			expect(Date.now() - started).toBeLessThan(1000);

			const temp = join(paths.configDir, ".config.toml.tmp");
			writeFileSync(temp, 'theme = "catppuccin-latte"\n', "utf8");
			renameSync(temp, configPath);
			await waitForTheme(daemon, "catppuccin-latte", 1000);

			writeFileSync(configPath, 'theme = "kanagawa-wave"\n', "utf8");
			await waitForTheme(daemon, "kanagawa-wave", 1000);
		});
	});

	test("a symlinked config applies target edits in place and by rename", async () => {
		const root = testRoot();
		const dotfiles = join(root, "dotfiles");
		mkdirSync(dotfiles, { recursive: true });
		const target = join(dotfiles, "config.toml");
		writeFileSync(target, 'theme = "catppuccin-mocha"\n', "utf8");
		const configDir = join(root, "symlink-config");
		mkdirSync(configDir, { recursive: true });
		symlinkSync(target, join(configDir, "config.toml"));
		const paths = pathsFor({ AURORA_CONFIG_DIR: configDir });
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");
			writeFileSync(target, 'theme = "kanagawa-wave"\n', "utf8");
			await waitForTheme(daemon, "kanagawa-wave", 1000);

			const temp = join(dotfiles, ".config.toml.tmp");
			writeFileSync(temp, 'theme = "catppuccin-latte"\n', "utf8");
			renameSync(temp, target);
			await waitForTheme(daemon, "catppuccin-latte", 1000);
		});
	});

	test("a renamed configDir is detected within 3000 ms and the new directory is watched", async () => {
		const root = testRoot();
		const configDir = join(root, "replace-config");
		const paths = pathsFor({ AURORA_CONFIG_DIR: configDir });
		writeConfigFile(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");
			renameSync(configDir, `${configDir}-old`);
			mkdirSync(configDir, { recursive: true });
			const configPath = join(configDir, "config.toml");
			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			await waitForTheme(daemon, "catppuccin-latte", 3000);

			writeFileSync(configPath, 'theme = "kanagawa-wave"\n', "utf8");
			await waitForTheme(daemon, "kanagawa-wave", 1000);
		});
	});

	test("retargeting the config symlink applies the new target", async () => {
		const root = testRoot();
		const targetA = join(root, "target-a.toml");
		const targetB = join(root, "target-b.toml");
		writeFileSync(targetA, 'theme = "catppuccin-mocha"\n', "utf8");
		writeFileSync(targetB, 'theme = "catppuccin-latte"\n', "utf8");
		const configDir = join(root, "retarget-config");
		mkdirSync(configDir, { recursive: true });
		const configPath = join(configDir, "config.toml");
		symlinkSync(targetA, configPath);
		const paths = pathsFor({ AURORA_CONFIG_DIR: configDir });
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");
			const linkTemp = join(configDir, ".config.link.tmp");
			symlinkSync(targetB, linkTemp);
			renameSync(linkTemp, configPath);
			await waitForTheme(daemon, "catppuccin-latte", 2500);
		});
	});

	test("an injected watcher error resubscribes and keeps applying edits", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "watcher-error") });
		const configPath = writeConfigFile(paths, 'theme = "catppuccin-mocha"\n');
		type FakeWatcher = { dir: string; handlers: WatcherHandlers; closed: boolean };
		const watchers: FakeWatcher[] = [];
		let factoryCalls = 0;
		const createWatcher: CreateWatcher = (dir, handlers) => {
			factoryCalls += 1;
			const record: FakeWatcher = { dir, handlers, closed: false };
			watchers.push(record);
			return {
				close() {
					record.closed = true;
				},
			};
		};
		const service = createConfigService({ paths, createWatcher });
		try {
			service.loadInitial();
			service.startWatching();
			expect(factoryCalls).toBeGreaterThanOrEqual(1);
			const first = watchers[0];
			expect(first).toBeDefined();
			if (first === undefined) {
				throw new Error("missing watcher");
			}
			first.handlers.onError(new Error("watch failure"));
			expect(first.closed).toBe(true);
			expect(factoryCalls).toBeGreaterThan(1);

			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			const latest = watchers[watchers.length - 1];
			expect(latest?.closed).toBe(false);
			latest?.handlers.onChange();
			await waitFor(() => service.getTheme().activeTheme === "catppuccin-latte", 1000, 15);
		} finally {
			service.stop();
		}
	});

	test("truncate then quick rewrite applies only the full file; a 0-byte pause is never applied", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "truncate-config") });
		const configPath = writeConfigFile(paths, 'theme = "kanagawa-wave"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("kanagawa-wave");
			writeFileSync(configPath, "", "utf8");
			await new Promise((resolve) => setTimeout(resolve, 20));
			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			const observed = new Set<string>();
			await waitFor(
				async () => {
					observed.add((await getTheme(daemon)).activeTheme);
					return (await getTheme(daemon)).activeTheme === "catppuccin-latte";
				},
				1000,
				10,
			);
			expect(observed.has("catppuccin-mocha")).toBe(false);

			writeFileSync(configPath, 'theme = "kanagawa-wave"\n', "utf8");
			await waitForTheme(daemon, "kanagawa-wave", 1000);
			writeFileSync(configPath, "", "utf8");
			await new Promise((resolve) => setTimeout(resolve, 300));
			const paused = await getConfig(daemon);
			expect(paused.theme.activeTheme).toBe("kanagawa-wave");
			expect(paused.errors).toEqual([]);

			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			await waitForTheme(daemon, "catppuccin-latte", 1000);
		});
	});

	test("continuous directory events still reconcile within 500 ms", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "storm-config") });
		const configPath = writeConfigFile(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");
			const noise = join(paths.configDir, "noise.txt");
			const started = Date.now();
			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			const interval = setInterval(() => {
				writeFileSync(noise, String(Date.now()), "utf8");
			}, 10);
			try {
				await waitFor(
					async () => (await getTheme(daemon)).activeTheme === "catppuccin-latte",
					500,
					10,
				);
			} finally {
				clearInterval(interval);
			}
			expect(Date.now() - started).toBeLessThanOrEqual(500);
		});
	});
});

describe("broken saves keep the last valid config", () => {
	test("parse and validation failures keep the snapshot, then restoring the same bytes clears the error", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "invalid-config") });
		const initialText = [
			'theme = "catppuccin-latte"',
			"[appearance]",
			'background = "off"',
			"[keybindings.global]",
			'command_bar = ["ctrl+p"]',
		].join("\n");
		const configPath = writeConfigFile(paths, initialText);
		await withDaemonAt(paths, async (daemon) => {
			const initial = await getConfig(daemon);
			expect(initial.theme.activeTheme).toBe("catppuccin-latte");
			expect(initial.background.mode).toBe("off");
			expect(initial.keymap.global?.command_bar).toEqual(["ctrl+p"]);
			const revision1 = initial.revision;

			writeFileSync(configPath, 'theme = "x"\n[appearance\nbackground = 1\n', "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors[0]?.code === "config_invalid",
				1000,
				15,
			);
			const parseFailure = await getConfig(daemon);
			expect(parseFailure.errors[0]?.line).toEqual(expect.any(Number));
			expect(parseFailure.errors[0]?.column).toEqual(expect.any(Number));
			expect(parseFailure.theme.activeTheme).toBe("catppuccin-latte");
			expect(parseFailure.background.mode).toBe("off");
			expect(parseFailure.keymap.global?.command_bar).toEqual(["ctrl+p"]);
			expect(parseFailure.revision).toBe(revision1 + 1);

			writeFileSync(configPath, 'theme = "dracula"\n', "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors[0]?.key === "theme",
				1000,
				15,
			);
			const validationFailure = await getConfig(daemon);
			expect(validationFailure.errors[0]).toMatchObject({
				code: "config_invalid",
				key: "theme",
			});
			expect(validationFailure.theme.activeTheme).toBe("catppuccin-latte");
			expect(validationFailure.revision).toBe(revision1 + 2);

			writeFileSync(configPath, initialText, "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors.length === 0,
				1000,
				15,
			);
			const restored = await getConfig(daemon);
			expect(restored.theme.activeTheme).toBe("catppuccin-latte");
			expect(restored.background.mode).toBe("off");
			expect(restored.revision).toBe(revision1 + 3);
		});
	});

	test("a FIFO is rejected as not_regular_file and a 300 KB file as too_large without hanging", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "hostile-config") });
		const configPath = writeConfigFile(paths, 'theme = "catppuccin-latte"\n');
		await withDaemonAt(paths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-latte");
			unlinkSync(configPath);
			const made = spawnSync("mkfifo", [configPath], { encoding: "utf8" });
			expect(made.status).toBe(0);
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return view.errors[0]?.message.includes("not_regular_file") === true;
				},
				1500,
				15,
			);
			const fifoView = await getConfig(daemon);
			expect(fifoView.theme.activeTheme).toBe("catppuccin-latte");
			expect(fifoView.errors[0]?.code).toBe("config_invalid");

			unlinkSync(configPath);
			writeFileSync(configPath, "x".repeat(300000), "utf8");
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return view.errors[0]?.message.includes("too_large") === true;
				},
				1500,
				15,
			);
			const largeView = await getConfig(daemon);
			expect(largeView.theme.activeTheme).toBe("catppuccin-latte");
			expect(largeView.errors[0]?.code).toBe("config_invalid");
		});
	});

	test("several errors are reported in priority order with config_invalid highest", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "priority-config") });
		const configPath = writeConfigFile(paths, 'theme = "omarchy"\n');
		await withDaemonAt(paths, async (daemon) => {
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return view.errors[0]?.code === "omarchy_theme_unavailable";
				},
				1000,
				15,
			);
			const initial = await getConfig(daemon);
			expect(initial.errors.map((error) => error.code)).toEqual(["omarchy_theme_unavailable"]);
			expect(initial.theme.source).toBe("fallback");
			expect(initial.theme.error?.code).toBe("omarchy_theme_unavailable");

			writeFileSync(configPath, "theme =\n", "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors.length === 2,
				1000,
				15,
			);
			const combined = await getConfig(daemon);
			expect(combined.errors.map((error) => error.code)).toEqual([
				"config_invalid",
				"omarchy_theme_unavailable",
			]);
			expect(combined.theme.error?.code).toBe("config_invalid");
		});
	});

	test("deleting config.toml returns to defaults, and a missing configDir is watched once it appears", async () => {
		const paths = pathsFor({ AURORA_CONFIG_DIR: join(testRoot(), "delete-config") });
		const configPath = writeConfigFile(paths, 'theme = "kanagawa-wave"\n[appearance]\nbackground = "off"\n');
		await withDaemonAt(paths, async (daemon) => {
			const before = await getConfig(daemon);
			expect(before.theme.activeTheme).toBe("kanagawa-wave");
			expect(before.background.mode).toBe("off");
			writeFileSync(configPath, 'theme = "dracula"\n', "utf8");
			await waitFor(
				async () => (await getConfig(daemon)).errors.length === 1,
				1000,
				15,
			);
			unlinkSync(configPath);
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return view.errors.length === 0 && view.theme.activeTheme === "catppuccin-mocha";
				},
				1000,
				15,
			);
			const after = await getConfig(daemon);
			expect(after.background.mode).toBe("theme");
			expect(after.background.resolved).toBe("#1e1e2e");
			expect(after.keymap.global?.command_bar).toEqual(["ctrl+k"]);
			expect(after.revision).toBeGreaterThan(before.revision);
		});

		const missingDir = join(testRoot(), "missing-config-parent", "config");
		const missingPaths = pathsFor({ AURORA_CONFIG_DIR: missingDir });
		await withDaemonAt(missingPaths, async (daemon) => {
			expect((await getTheme(daemon)).activeTheme).toBe("catppuccin-mocha");
			mkdirSync(missingDir, { recursive: true });
			writeFileSync(join(missingDir, "config.toml"), 'theme = "catppuccin-latte"\n', "utf8");
			await waitForTheme(daemon, "catppuccin-latte", 3000);
			expect(existsSync(join(missingDir, "config.toml"))).toBe(true);
		});
	});
});
