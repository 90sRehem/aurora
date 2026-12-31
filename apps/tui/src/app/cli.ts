#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { createCliRenderer } from "@opentui/core";
import { PROTOCOL_VERSION } from "@aurora/contracts";
import {
	ensureDaemon,
	readDaemonDiscovery,
	resolveAuroraPaths,
	type AuroraPaths,
	type EnsureDaemonResult,
} from "@aurora/runner";
import {
	createHttpAuroraClient,
	uiStatePath,
	type AuroraClient,
} from "../shared";
import { killRegisteredTerminalGroups } from "../features/cockpit";
import { startShellLifecycle, type RendererLike } from "./run-shell";

export const DAEMON_SUBCOMMANDS: readonly string[] = ["daemon", "config", "keybinds", "theme"];

export function resolveDaemonCliPath(): string {
	try {
		return Bun.resolveSync("@aurora/daemon/cli", import.meta.dir);
	} catch {
		return resolve(
			fileURLToPath(new URL("../../../daemon/src/app/cli.ts", import.meta.url)),
		);
	}
}

export type CliIo = {
	readonly stdout?: { write(text: string): unknown; readonly isTTY?: boolean };
	readonly stderr?: { write(text: string): unknown; readonly isTTY?: boolean };
	readonly stdin?: { readonly isTTY?: boolean };
};

export type CliDeps = {
	readonly io?: CliIo;
	readonly ensureDaemonImpl?: typeof ensureDaemon;
	readonly createRendererImpl?: (config: Record<string, unknown>) => Promise<RendererLike>;
	readonly spawnDaemonCliImpl?: (
		args: readonly string[],
		env: Record<string, string | undefined>,
	) => Promise<number>;
	readonly pathsImpl?: (env: Record<string, string | undefined>) => AuroraPaths;
	readonly clientFactory?: (options: { baseUrl: string; token: string }) => AuroraClient;
	readonly runSessionImpl?: typeof startShellLifecycle;
	readonly initialCwd?: string;
	readonly statePath?: string;
};

function writeLine(target: { write(text: string): unknown }, line: string): void {
	target.write(`${line}\n`);
}

function spawnDaemonCli(
	args: readonly string[],
	env: Record<string, string | undefined>,
): Promise<number> {
	return new Promise((resolveExit) => {
		const child = spawn(process.execPath, [resolveDaemonCliPath(), ...args], {
			env: { ...process.env, ...env },
			stdio: ["inherit", "inherit", "inherit"],
		});
		child.once("error", () => resolveExit(1));
		child.once("exit", (code, signal) => {
			if (code !== null) {
				resolveExit(code);
				return;
			}
			resolveExit(signal === null ? 1 : 128);
		});
	});
}

export function formatEnsureError(result: Extract<EnsureDaemonResult, { status: "error" }>): {
	readonly message: string;
	readonly exitCode: number;
} {
	if (result.code === "protocol_mismatch") {
		const daemonVersion = result.daemonProtocolVersion ?? 0;
		const clientVersion = result.clientProtocolVersion ?? PROTOCOL_VERSION;
		return {
			message: `error protocol_mismatch: daemon ${daemonVersion}, client ${clientVersion} - pare com aurora daemon stop (recusa com turnos ativos: espere terminarem ou use --force, que os interrompe)`,
			exitCode: 2,
		};
	}
	return { message: `error ${result.code}: ${result.message}`, exitCode: result.exitCode };
}

export async function runInteractive(
	env: Record<string, string | undefined>,
	deps: CliDeps,
): Promise<number> {
	const io = deps.io ?? {};
	const stderr = io.stderr ?? process.stderr;
	const paths = (deps.pathsImpl ?? resolveAuroraPaths)(env);
	const daemonCli = resolveDaemonCliPath();
	const ensure = deps.ensureDaemonImpl ?? ensureDaemon;
	const result = await ensure({
		paths,
		spawnCommand: [process.execPath, daemonCli, "daemon", "serve"],
		env,
	});
	if (result.status === "error") {
		const formatted = formatEnsureError(result);
		writeLine(stderr, formatted.message);
		return formatted.exitCode;
	}
	const createRenderer =
		deps.createRendererImpl ??
		(async (config: Record<string, unknown>) =>
			(await createCliRenderer(config)) as unknown as RendererLike);
	const renderer = await createRenderer({
		exitOnCtrlC: false,
		exitSignals: [],
		useKittyKeyboard: {},
		useMouse: false,
	});
	const client = (deps.clientFactory ?? createHttpAuroraClient)({
		baseUrl: `http://127.0.0.1:${result.record.port}`,
		token: result.record.token,
	});
	const statePath = deps.statePath ?? uiStatePath(paths.stateDir);
	const lifecycleFactory = deps.runSessionImpl ?? startShellLifecycle;
	const rediscover = async () => {
		const discovery = readDaemonDiscovery(paths.profileDir);
		if (discovery.status !== "ok") return null;
		return {
			baseUrl: `http://127.0.0.1:${discovery.record.port}`,
			token: discovery.record.token,
			instanceId: discovery.record.instanceId,
		};
	};
	const lifecycle = lifecycleFactory({
		renderer,
		client,
		initialCwd: deps.initialCwd ?? process.cwd(),
		statePath,
		initialInstanceId: result.record.instanceId,
		rediscover,
		stderr,
		cleanup: () => {
			killRegisteredTerminalGroups();
		},
	});
	return await lifecycle.done;
}

export async function main(
	argv: readonly string[],
	env: Record<string, string | undefined> = process.env,
	deps: CliDeps = {},
): Promise<number> {
	const io = deps.io ?? {};
	const stdout = io.stdout ?? process.stdout;
	const stderr = io.stderr ?? process.stderr;
	const stdin = io.stdin ?? process.stdin;
	const command = argv[0];
	if (command !== undefined && DAEMON_SUBCOMMANDS.includes(command)) {
		const spawnImpl = deps.spawnDaemonCliImpl ?? spawnDaemonCli;
		return await spawnImpl(argv, env);
	}
	if (command !== undefined) {
		writeLine(stderr, "usage: aurora [daemon|config|keybinds|theme] ...");
		return 1;
	}
	if (stdout.isTTY !== true || stdin.isTTY !== true) {
		writeLine(stderr, "error not_a_tty: aurora needs an interactive terminal");
		return 2;
	}
	try {
		return await runInteractive(env, deps);
	} catch (error) {
		const code =
			error !== null &&
			typeof error === "object" &&
			"code" in error &&
			typeof (error as { code?: unknown }).code === "string"
				? ((error as { code: string }).code)
				: "startup_failed";
		writeLine(stderr, `error ${code}: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}
}

if (import.meta.main) {
	const exitCode = await main(process.argv.slice(2));
	process.exit(exitCode);
}

export const AURORA_CLI_ENTRY = join("apps", "tui", "src", "app", "cli.ts");
