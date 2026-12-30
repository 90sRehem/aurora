#!/usr/bin/env bun
import {
	closeSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HealthResponseSchema, PROTOCOL_VERSION } from "@aurora/contracts";
import { KEYBIND_CATALOG, KEYBIND_SCOPES, keybindsDoctor, resolveKeymap } from "@aurora/domain";
import {
	ensureDaemon,
	readDaemonDiscovery,
	resolveAuroraPaths,
	stopDaemon,
} from "@aurora/runner";
import {
	CONFIG_FILE_MAX_BYTES,
	OMARCHY_AURORA_TEMPLATE,
	configInitTemplate,
	invalidConfigFile,
	parseConfigText,
	readBoundedRegularFile,
} from "../features/config";
import { sanitizeMessage } from "../shared/errors";
import { newPrefixedId } from "../shared/ids";
import { resolveDaemonPort, startDaemon } from "./daemon-lifecycle";
import { composedMigrations, composedPrepare, composedRecoveryHooks } from "./compose";

function writeOut(line: string): void {
	process.stdout.write(`${line}\n`);
}

function writeErr(line: string): void {
	process.stderr.write(`${line}\n`);
}

function isFlag(argv: readonly string[], flag: string): boolean {
	return argv.includes(flag);
}

async function runServe(env: Record<string, string | undefined>): Promise<number> {
	try {
		const paths = resolveAuroraPaths(env);
		const port = resolveDaemonPort(env);
		const daemon = startDaemon({
			paths,
			port,
			migrations: composedMigrations(),
			recoveryHooks: composedRecoveryHooks(),
			prepare: composedPrepare,
		});
		await daemon.whenStopped;
		return 0;
	} catch (error) {
		const code =
			typeof error === "object" && error !== null && "code" in error
				? String((error as { code: unknown }).code)
				: "startup_failed";
		const exitCode =
			typeof error === "object" && error !== null && "exitCode" in error
				? Number((error as { exitCode: unknown }).exitCode)
				: 1;
		const message = error instanceof Error ? error.message : String(error);
		writeErr(`error ${code}: ${message}`);
		return Number.isInteger(exitCode) && exitCode !== 0 ? exitCode : 1;
	}
}

async function runStart(env: Record<string, string | undefined>): Promise<number> {
	const paths = resolveAuroraPaths(env);
	const cliEntry = fileURLToPath(import.meta.url);
	const result = await ensureDaemon({
		paths,
		spawnCommand: [process.execPath, cliEntry, "daemon", "serve"],
		env,
	});
	if (result.status === "error") {
		writeErr(`error ${result.code}: ${result.message}`);
		return result.exitCode;
	}
	writeOut(
		`daemon ${result.attached ? "attached" : "started"} pid=${result.record.pid} port=${result.record.port} instanceId=${result.record.instanceId}`,
	);
	return 0;
}

async function runStop(
	env: Record<string, string | undefined>,
	rest: readonly string[],
): Promise<number> {
	const paths = resolveAuroraPaths(env);
	const result = await stopDaemon({ paths, force: isFlag(rest, "--force") });
	switch (result.status) {
		case "stopped":
			writeOut("stopped");
			return 0;
		case "not_running":
			writeOut("not running");
			return 0;
		case "refused":
			writeErr(
				`error active_work: daemon has active work (${result.activeRuns}); use --force to stop`,
			);
			return 1;
		case "unreachable":
			writeErr(`error unreachable: ${result.detail}`);
			return 2;
		case "timeout":
			writeErr("error stop_timeout: daemon did not exit in time");
			return 2;
	}
}

async function runStatus(env: Record<string, string | undefined>): Promise<number> {
	const paths = resolveAuroraPaths(env);
	const discovery = readDaemonDiscovery(paths.profileDir);
	if (discovery.status !== "ok") {
		writeOut("not running");
		return 2;
	}
	const record = discovery.record;
	try {
		const response = await fetch(`http://127.0.0.1:${record.port}/api/health`, {
			signal: AbortSignal.timeout(1000),
		});
		if (response.status !== 200) {
			writeOut("not running");
			return 2;
		}
		const parsed = HealthResponseSchema.safeParse(await response.json());
		if (
			!parsed.success ||
			parsed.data.instanceId !== record.instanceId ||
			parsed.data.protocolVersion !== PROTOCOL_VERSION
		) {
			writeOut("not running");
			return 2;
		}
		writeOut(
			`running pid=${record.pid} port=${record.port} instanceId=${record.instanceId}`,
		);
		return 0;
	} catch {
		writeOut("not running");
		return 2;
	}
}

async function runDaemon(
	subcommand: string | undefined,
	rest: readonly string[],
	env: Record<string, string | undefined>,
): Promise<number> {
	switch (subcommand) {
		case "serve":
			return await runServe(env);
		case "start":
			return await runStart(env);
		case "stop":
			return await runStop(env, rest);
		case "status":
			return await runStatus(env);
		default:
			writeErr("usage: aurora daemon <serve|start|stop|status>");
			return 1;
	}
}

function runConfig(
	subcommand: string | undefined,
	env: Record<string, string | undefined>,
): number {
	if (subcommand !== "init") {
		writeErr("usage: aurora config init");
		return 1;
	}
	const paths = resolveAuroraPaths(env);
	const configPath = join(paths.configDir, "config.toml");
	try {
		mkdirSync(paths.configDir, { recursive: true });
		const fd = openSync(
			configPath,
			fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
			0o644,
		);
		try {
			writeSync(fd, configInitTemplate(), null, "utf8");
		} finally {
			closeSync(fd);
		}
		writeOut("created config.toml");
		return 0;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST" || code === "ELOOP") {
			writeErr("error path_exists: config.toml already exists");
			return 1;
		}
		writeErr(`error config_init_failed: ${code ?? "unknown"}`);
		return 1;
	}
}

function runKeybinds(
	subcommand: string | undefined,
	rest: readonly string[],
	env: Record<string, string | undefined>,
): number {
	if (subcommand !== "doctor") {
		writeErr("usage: aurora keybinds doctor [--config <path>]");
		return 1;
	}
	let explicitConfig: string | null = null;
	for (let index = 0; index < rest.length; index += 1) {
		const argument = rest[index];
		if (argument === "--config") {
			const value = rest[index + 1];
			if (value === undefined) {
				writeErr("error invalid_request: --config requires a path");
				return 1;
			}
			explicitConfig = value;
			index += 1;
			continue;
		}
		if (argument !== undefined && argument.startsWith("--config=")) {
			explicitConfig = argument.slice("--config=".length);
			continue;
		}
		writeErr("usage: aurora keybinds doctor [--config <path>]");
		return 1;
	}
	const configPath =
		explicitConfig !== null
			? resolve(explicitConfig)
			: join(resolveAuroraPaths(env).configDir, "config.toml");

	const read = readBoundedRegularFile(configPath, CONFIG_FILE_MAX_BYTES);
	let overrides: Record<string, Record<string, string[]>> = {};
	let parseError = null;
	if (read.kind === "ok") {
		const parsed = parseConfigText(read.text);
		if (parsed.error !== null) {
			parseError = parsed.error;
		} else {
			overrides = parsed.config.keybindingOverrides;
		}
	} else if (read.kind === "missing") {
		overrides = {};
	} else {
		const reason =
			read.kind === "not_regular_file"
				? "not_regular_file"
				: read.kind === "too_large"
					? "too_large"
					: "unreadable";
		parseError = invalidConfigFile(reason).error;
	}

	if (parseError !== null) {
		const details = [
			`config_invalid`,
			parseError.key === undefined ? null : `key=${sanitizeMessage(parseError.key)}`,
			parseError.line === undefined ? null : `line=${parseError.line}`,
			parseError.column === undefined ? null : `column=${parseError.column}`,
			sanitizeMessage(parseError.message),
		].filter((part): part is string => part !== null);
		writeErr(details.join(" "));
		return 2;
	}

	const keymap = resolveKeymap(overrides);
	for (const scope of KEYBIND_SCOPES) {
		writeOut(`[${scope}]`);
		for (const action of Object.keys(KEYBIND_CATALOG[scope])) {
			const chords = keymap[scope][action] ?? [];
			writeOut(`${action} = ${chords.length === 0 ? "(unbound)" : chords.join(", ")}`);
		}
	}
	const findings = keybindsDoctor(keymap);
	for (const finding of findings) {
		const actions = finding.actions.map((action) => sanitizeMessage(action)).join(", ");
		writeOut(
			`${finding.kind} scope=${sanitizeMessage(finding.scope)} chord=${sanitizeMessage(finding.chord)} actions=${actions}`,
		);
	}
	return findings.length === 0 ? 0 : 1;
}

function writeThemeTemplateExclusive(target: string): void {
	const fd = openSync(
		target,
		fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
		0o644,
	);
	try {
		writeSync(fd, OMARCHY_AURORA_TEMPLATE, null, "utf8");
	} finally {
		closeSync(fd);
	}
}

function runTheme(
	subcommand: string | undefined,
	rest: readonly string[],
	env: Record<string, string | undefined>,
): number {
	if (subcommand !== "install-omarchy") {
		writeErr("usage: aurora theme install-omarchy [--force]");
		return 1;
	}
	let force = false;
	for (const argument of rest) {
		if (argument === "--force") {
			force = true;
			continue;
		}
		writeErr("usage: aurora theme install-omarchy [--force]");
		return 1;
	}
	const paths = resolveAuroraPaths(env);
	const target = join(paths.omarchyConfigDir, "themed", "aurora.json.tpl");
	try {
		mkdirSync(dirname(target), { recursive: true });
		if (!force) {
			writeThemeTemplateExclusive(target);
		} else {
			let exists = true;
			try {
				lstatSync(target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					exists = false;
				} else {
					throw error;
				}
			}
			if (!exists) {
				writeThemeTemplateExclusive(target);
			} else {
				const stats = lstatSync(target);
				if (!stats.isFile()) {
					writeErr("error not_regular_file: existing template path is not a regular file");
					return 1;
				}
				const temp = join(dirname(target), `.aurora.json.tpl.${newPrefixedId("tpl")}.tmp`);
				try {
					writeThemeTemplateExclusive(temp);
					renameSync(temp, target);
				} catch (error) {
					try {
						unlinkSync(temp);
					} catch {
						// The temp file may not have been created.
					}
					throw error;
				}
			}
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EEXIST" || code === "ELOOP") {
			writeErr("error path_exists: template already exists; pass --force to replace it");
			return 1;
		}
		writeErr(`error theme_install_failed: ${code ?? "unknown"}`);
		return 1;
	}
	writeOut(
		`installed ${target}; run omarchy-theme-refresh or switch the Omarchy theme to render it`,
	);
	return 0;
}

export async function main(
	argv: readonly string[],
	env: Record<string, string | undefined> = process.env,
): Promise<number> {
	const [command, subcommand, ...rest] = argv;
	switch (command) {
		case "daemon":
			return await runDaemon(subcommand, rest, env);
		case "config":
			return runConfig(subcommand, env);
		case "keybinds":
			return runKeybinds(subcommand, rest, env);
		case "theme":
			return runTheme(subcommand, rest, env);
		default:
			writeErr("usage: aurora <daemon|config|keybinds|theme> ...");
			return 1;
	}
}

if (import.meta.main) {
	const exitCode = await main(process.argv.slice(2));
	process.exit(exitCode);
}
