import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ConfigView } from "@aurora/contracts";
import { resolveAuroraPaths, type AuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { themePresets } from "../src/features/config";
import { testRoot, waitFor } from "./support";

function labeledPaths(label: string): AuroraPaths {
	const base = join(testRoot(), "s8", label);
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

async function getConfig(daemon: DaemonHandle): Promise<ConfigView> {
	const response = await fetch(`http://127.0.0.1:${daemon.port}/api/config`, {
		headers: { authorization: `Bearer ${daemon.token}` },
	});
	expect(response.status).toBe(200);
	return (await response.json()) as ConfigView;
}

async function putTheme(
	daemon: DaemonHandle,
	body: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
	const response = await fetch(`http://127.0.0.1:${daemon.port}/api/config/theme`, {
		method: "PUT",
		headers: {
			authorization: `Bearer ${daemon.token}`,
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	});
	return {
		status: response.status,
		json: (await response.json()) as Record<string, unknown>,
	};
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

function overrideRows(daemon: DaemonHandle): Array<Record<string, unknown>> {
	return daemon.store.sqlite
		.query("SELECT * FROM theme_override;")
		.all() as Array<Record<string, unknown>>;
}

function auditRows(daemon: DaemonHandle, action: string): Array<Record<string, unknown>> {
	return daemon.store.sqlite
		.query("SELECT * FROM effect_audit WHERE action = ? ORDER BY created_at, operation_id;")
		.all(action) as Array<Record<string, unknown>>;
}

describe("PUT /api/config/theme override", () => {
	test("persists the override through the operator effect, publishes before answering, and leaves config.toml untouched", async () => {
		const paths = labeledPaths("basic");
		const initialConfig = [
			'theme = "catppuccin-mocha"',
			"[appearance]",
			'background = "theme"',
			"[keybindings.global]",
			'command_bar = ["ctrl+k"]',
		].join("\n");
		const configPath = writeConfig(paths, initialConfig);
		await withDaemonAt(paths, async (daemon) => {
			const before = await getConfig(daemon);
			expect(before.overrideActive).toBe(false);
			const response = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(response.status).toBe(200);
			expect(response.json).toEqual({
				activeTheme: "kanagawa-wave",
				palette: themePresets["kanagawa-wave"].manifest.palette,
			});

			const after = await getConfig(daemon);
			expect(after.overrideActive).toBe(true);
			expect(after.theme.activeTheme).toBe("kanagawa-wave");
			expect(after.theme.source).toBe("preset");
			expect(after.theme.palette).toEqual(
				themePresets["kanagawa-wave"].manifest.palette,
			);
			expect(after.background.mode).toBe("off");
			expect(after.background.resolved).toBeNull();
			expect(after.theme.backgroundMode).toBe("off");
			expect(after.errors).toEqual([]);
			expect(after.revision).toBe(before.revision + 1);
			expect(readFileSync(configPath, "utf8")).toBe(initialConfig);

			const rows = overrideRows(daemon);
			expect(rows.length).toBe(1);
			expect(rows[0]).toMatchObject({
				id: 1,
				theme: "kanagawa-wave",
				background_mode: "off",
				base_theme: "catppuccin-mocha",
				base_background: "theme",
			});
			expect(String(rows[0]?.updated_at)).toMatch(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
			);

			const audits = auditRows(daemon, "config.override.write");
			expect(audits.length).toBe(1);
			expect(audits[0]).toMatchObject({
				origin: "operator",
				outcome: "completed",
				grant_id: null,
				target: "config:theme",
			});
		});
	});

	test("validates both fields strictly and normalizes hex backgroundMode", async () => {
		const paths = labeledPaths("validation");
		writeConfig(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			const invalidCases: Array<{ body: Record<string, unknown>; path: string }> = [
				{ body: { theme: "dracula", backgroundMode: "off" }, path: "theme" },
				{ body: { theme: "kanagawa-wave", backgroundMode: "#fff" }, path: "backgroundMode" },
				{ body: { theme: "kanagawa-wave", backgroundMode: "blue" }, path: "backgroundMode" },
				{ body: { theme: "kanagawa-wave" }, path: "backgroundMode" },
				{ body: { backgroundMode: "off" }, path: "theme" },
				{
					body: { theme: "kanagawa-wave", backgroundMode: "off", extra: 1 },
					path: "extra",
				},
			];
			for (const entry of invalidCases) {
				const response = await putTheme(daemon, entry.body);
				expect(response.status).toBe(400);
				expect(response.json.error).toBe("invalid_request");
				const issues = response.json.issues as Array<{ path: string }>;
				expect(issues.some((issue) => issue.path === entry.path)).toBe(true);
			}
			expect(overrideRows(daemon)).toEqual([]);
			expect(auditRows(daemon, "config.override.write")).toEqual([]);

			const normalized = await putTheme(daemon, {
				theme: "catppuccin-latte",
				backgroundMode: "#AABBCC",
			});
			expect(normalized.status).toBe(200);
			const after = await getConfig(daemon);
			expect(after.background.mode).toBe("#aabbcc");
			expect(after.background.resolved).toBe("#aabbcc");
			expect(after.theme.mode).toBe("light");
		});
	});

	test("PUT succeeds while config.toml is invalid using the last applied snapshot as base", async () => {
		const paths = labeledPaths("invalid-base");
		const configPath = writeConfig(
			paths,
			'theme = "catppuccin-mocha"\n[appearance]\nbackground = "off"\n',
		);
		await withDaemonAt(paths, async (daemon) => {
			expect((await getConfig(daemon)).errors).toEqual([]);
			writeFileSync(configPath, 'theme = "dracula"\n', "utf8");
			await waitFor(async () => (await getConfig(daemon)).errors.length === 1, 1000, 15);

			const response = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "theme",
			});
			expect(response.status).toBe(200);
			const after = await getConfig(daemon);
			expect(after.overrideActive).toBe(true);
			expect(after.theme.activeTheme).toBe("kanagawa-wave");
			expect(after.background.mode).toBe("theme");
			expect(after.background.resolved).toBe("#1f1f28");
			expect(after.errors[0]?.code).toBe("config_invalid");
			const row = overrideRows(daemon)[0];
			expect(row).toMatchObject({
				base_theme: "catppuccin-mocha",
				base_background: "off",
			});
			expect(auditRows(daemon, "config.override.write").length).toBe(1);
		});
	});

	test("other config edits keep the override; file theme/background changes and deletion clear it through the system effect", async () => {
		const paths = labeledPaths("clear-rules");
		const configPath = writeConfig(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			const put = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put.status).toBe(200);

			writeFileSync(
				configPath,
				'theme = "catppuccin-mocha"\n[keybindings.global]\ncommand_bar = ["ctrl+p"]\n',
				"utf8",
			);
			await waitFor(
				async () =>
					(await getConfig(daemon)).keymap.global?.command_bar?.[0] === "ctrl+p",
				1000,
				15,
			);
			const kept = await getConfig(daemon);
			expect(kept.overrideActive).toBe(true);
			expect(kept.theme.activeTheme).toBe("kanagawa-wave");
			expect(kept.background.mode).toBe("off");
			expect(auditRows(daemon, "config.override.clear")).toEqual([]);

			writeFileSync(configPath, 'theme = "dracula"\n', "utf8");
			await waitFor(async () => (await getConfig(daemon)).errors.length === 1, 1000, 15);
			const invalid = await getConfig(daemon);
			expect(invalid.overrideActive).toBe(true);
			expect(invalid.theme.activeTheme).toBe("kanagawa-wave");
			expect(invalid.background.mode).toBe("off");
			expect(auditRows(daemon, "config.override.clear")).toEqual([]);

			const fileChanged = 'theme = "catppuccin-latte"\n';
			writeFileSync(configPath, fileChanged, "utf8");
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return !view.overrideActive && view.errors.length === 0;
				},
				1000,
				15,
			);
			const cleared = await getConfig(daemon);
			expect(cleared.theme.activeTheme).toBe("catppuccin-latte");
			expect(cleared.background.mode).toBe("theme");
			expect(cleared.background.resolved).toBe("#eff1f5");
			expect(cleared.overrideActive).toBe(false);
			expect(overrideRows(daemon)).toEqual([]);
			const clears = auditRows(daemon, "config.override.clear");
			expect(clears.length).toBe(1);
			expect(clears[0]).toMatchObject({
				origin: "system",
				outcome: "completed",
				grant_id: null,
				target: "config:theme",
			});
			expect(readFileSync(configPath, "utf8")).toBe(fileChanged);

			const put2 = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put2.status).toBe(200);
			writeFileSync(
				configPath,
				'theme = "catppuccin-latte"\n[appearance]\nbackground = "theme"\n',
				"utf8",
			);
			await waitFor(
				async () => !(await getConfig(daemon)).overrideActive,
				1000,
				15,
			);
			const clearedByBackground = await getConfig(daemon);
			expect(clearedByBackground.theme.activeTheme).toBe("catppuccin-latte");
			expect(clearedByBackground.background.mode).toBe("theme");
			expect(auditRows(daemon, "config.override.clear").length).toBe(2);

			const put3 = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "theme",
			});
			expect(put3.status).toBe(200);
			unlinkSync(configPath);
			await waitFor(
				async () => !(await getConfig(daemon)).overrideActive,
				1000,
				15,
			);
			const afterDelete = await getConfig(daemon);
			expect(afterDelete.theme.activeTheme).toBe("catppuccin-mocha");
			expect(afterDelete.background.mode).toBe("theme");
			expect(afterDelete.errors).toEqual([]);
			expect(auditRows(daemon, "config.override.clear").length).toBe(3);
		});
	});

	test("a DB error during override clear keeps the daemon alive, logs, and the next valid edit applies", async () => {
		const paths = labeledPaths("db-error-reload");
		const configPath = writeConfig(paths, 'theme = "catppuccin-mocha"\n');
		const logs: string[] = [];
		const unhandled: unknown[] = [];
		const listener = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", listener);
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			prepare: composedPrepare,
			logger: (line) => logs.push(line),
		});
		try {
			const put = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put.status).toBe(200);
			daemon.store.sqlite.exec(
				"CREATE TRIGGER block_override_delete BEFORE DELETE ON theme_override BEGIN SELECT RAISE(ABORT, 'db error simulated'); END;",
			);
			writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
			await waitFor(
				() => logs.some((line) => line.startsWith("config_reload_failed:")),
				2000,
				10,
			);
			expect(unhandled).toEqual([]);
			const still = await getConfig(daemon);
			expect(still.overrideActive).toBe(true);
			expect(still.theme.activeTheme).toBe("kanagawa-wave");
			expect(still.background.mode).toBe("off");
			const health = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
			expect(health.status).toBe(200);

			daemon.store.sqlite.exec("DROP TRIGGER block_override_delete;");
			writeFileSync(
				configPath,
				'theme = "catppuccin-latte"\n[appearance]\nbackground = "theme"\n',
				"utf8",
			);
			await waitFor(
				async () => {
					const view = await getConfig(daemon);
					return !view.overrideActive && view.theme.activeTheme === "catppuccin-latte";
				},
				2500,
				15,
			);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", listener);
			if (!daemon.stopping) {
				daemon.requestStop(true);
			}
			await daemon.whenStopped;
		}
	});

	test("a pending reload read is discarded when PUT publishes, then the keybind edit applies on top of the override", async () => {
		const paths = labeledPaths("race");
		const configPath = writeConfig(
			paths,
			'theme = "catppuccin-mocha"\n[keybindings.global]\ncommand_bar = ["ctrl+k"]\n',
		);
		await withDaemonAt(paths, async (daemon) => {
			expect((await getConfig(daemon)).keymap.global?.command_bar).toEqual(["ctrl+k"]);
			writeFileSync(
				configPath,
				'theme = "catppuccin-mocha"\n[keybindings.global]\ncommand_bar = ["ctrl+p"]\n',
				"utf8",
			);
			await new Promise((resolve) => setTimeout(resolve, 95));
			const put = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put.status).toBe(200);
			await waitFor(
				async () =>
					(await getConfig(daemon)).keymap.global?.command_bar?.[0] === "ctrl+p",
				1000,
				10,
			);
			const after = await getConfig(daemon);
			expect(after.overrideActive).toBe(true);
			expect(after.theme.activeTheme).toBe("kanagawa-wave");
			expect(after.background.mode).toBe("off");
			expect(after.keymap.global?.command_bar).toEqual(["ctrl+p"]);
			expect(after.errors).toEqual([]);
			expect(auditRows(daemon, "config.override.write").length).toBe(1);
			expect(auditRows(daemon, "config.override.clear")).toEqual([]);
		});
	});
});

describe("theme override across restarts", () => {
	test("survives restart while the file matches its base, clears on a changed valid file, and stays for an invalid file", async () => {
		const paths = labeledPaths("restart");
		const configPath = writeConfig(paths, 'theme = "catppuccin-mocha"\n');
		await withDaemonAt(paths, async (daemon) => {
			const put = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put.status).toBe(200);
		});

		await withDaemonAt(paths, async (daemon) => {
			const restarted = await getConfig(daemon);
			expect(restarted.overrideActive).toBe(true);
			expect(restarted.theme.activeTheme).toBe("kanagawa-wave");
			expect(restarted.background.mode).toBe("off");
			expect(restarted.errors).toEqual([]);
			expect(auditRows(daemon, "config.override.clear")).toEqual([]);
		});

		writeFileSync(configPath, 'theme = "catppuccin-latte"\n', "utf8");
		await withDaemonAt(paths, async (daemon) => {
			const afterValidChange = await getConfig(daemon);
			expect(afterValidChange.overrideActive).toBe(false);
			expect(afterValidChange.theme.activeTheme).toBe("catppuccin-latte");
			expect(afterValidChange.background.mode).toBe("theme");
			expect(overrideRows(daemon)).toEqual([]);
			const clears = auditRows(daemon, "config.override.clear");
			expect(clears.length).toBe(1);
			expect(clears[0]).toMatchObject({ origin: "system", outcome: "completed" });
		});

		await withDaemonAt(paths, async (daemon) => {
			const put = await putTheme(daemon, {
				theme: "kanagawa-wave",
				backgroundMode: "off",
			});
			expect(put.status).toBe(200);
		});
		writeFileSync(configPath, 'theme = "dracula"\n', "utf8");
		await withDaemonAt(paths, async (daemon) => {
			const afterInvalid = await getConfig(daemon);
			expect(afterInvalid.overrideActive).toBe(true);
			expect(afterInvalid.theme.activeTheme).toBe("kanagawa-wave");
			expect(afterInvalid.background.mode).toBe("off");
			expect(afterInvalid.errors[0]?.code).toBe("config_invalid");
			expect(auditRows(daemon, "config.override.clear").length).toBe(1);
			expect(existsSync(configPath)).toBe(true);
			expect(overrideRows(daemon).length).toBe(1);
		});
	});
});
