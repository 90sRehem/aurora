#!/usr/bin/env bun
import {
	closeSync,
	constants as fsConstants,
	mkdirSync,
	openSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HealthResponseSchema, PROTOCOL_VERSION } from "@aurora/contracts";
import {
	ensureDaemon,
	readDaemonDiscovery,
	resolveAuroraPaths,
	stopDaemon,
} from "@aurora/runner";
import { configInitTemplate } from "../features/config";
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
		default:
			writeErr("usage: aurora <daemon|config|keybinds|theme> ...");
			return 1;
	}
}

if (import.meta.main) {
	const exitCode = await main(process.argv.slice(2));
	process.exit(exitCode);
}
