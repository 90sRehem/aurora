import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	HealthResponseSchema,
	PROTOCOL_VERSION,
	type DiscoveryRecord,
	type HealthResponse,
} from "@aurora/contracts";
import { readDaemonDiscovery } from "./discovery";
import type { AuroraPaths } from "./paths";

export type EnsureDaemonOptions = {
	readonly paths: AuroraPaths;
	readonly spawnCommand: readonly string[];
	readonly env?: Record<string, string | undefined>;
	readonly startTimeoutMs?: number;
	readonly pollIntervalMs?: number;
	readonly logPath?: string;
	readonly fetchImpl?: typeof fetch;
	readonly spawnImpl?: typeof nodeSpawn;
	readonly now?: () => number;
};

export type EnsureDaemonResult =
	| {
			readonly status: "ok";
			readonly attached: boolean;
			readonly record: DiscoveryRecord;
	  }
	| {
			readonly status: "error";
			readonly code: string;
			readonly exitCode: number;
			readonly message: string;
			readonly logPath?: string;
			readonly clientProtocolVersion?: number;
			readonly daemonProtocolVersion?: number;
	  };

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchHealth(
	port: number,
	fetchImpl: typeof fetch,
): Promise<HealthResponse | null> {
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
			signal: AbortSignal.timeout(1000),
		});
		if (response.status !== 200) {
			return null;
		}
		const parsed = HealthResponseSchema.safeParse(await response.json());
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function readLogSize(logPath: string): number {
	try {
		return statSync(logPath).size;
	} catch {
		return 0;
	}
}

function readLogReason(logPath: string, offset: number): string | null {
	try {
		const content = readFileSync(logPath);
		const start = Math.min(offset, content.byteLength);
		const appended = content.subarray(start).toString("utf8");
		let reason: string | null = null;
		for (const match of appended.matchAll(/(?:^|\n)error ([a-z0-9_]+):/g)) {
			reason = match[1] ?? reason;
		}
		return reason;
	} catch {
		return null;
	}
}

function startTimeoutFromEnv(env: Record<string, string | undefined>): number {
	const raw = env.AURORA_START_TIMEOUT_MS;
	if (raw === undefined || raw === "") {
		return 60000;
	}
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 60000;
}

export async function ensureDaemon(options: EnsureDaemonOptions): Promise<EnsureDaemonResult> {
	const env = options.env ?? process.env;
	const fetchImpl = options.fetchImpl ?? fetch;
	const spawnImpl = options.spawnImpl ?? nodeSpawn;
	const now = options.now ?? Date.now;
	const pollIntervalMs = options.pollIntervalMs ?? 50;
	const startTimeoutMs = options.startTimeoutMs ?? startTimeoutFromEnv(env);
	const logPath = options.logPath ?? join(options.paths.stateDir, "daemon.log");

	const initial = readDaemonDiscovery(options.paths.profileDir);
	if (initial.status === "insecure") {
		return {
			status: "error",
			code: "discovery_insecure",
			exitCode: 1,
			message: `insecure daemon discovery: ${initial.reason}`,
		};
	}

	let child: ChildProcess | null = null;
	const childState: { exit: { code: number | null; signal: NodeJS.Signals | null } | null } = {
		exit: null,
	};
	let spawned = false;
	let logOffset = 0;

	function spawnServe(): void {
		spawned = true;
		mkdirSync(options.paths.stateDir, { recursive: true });
		logOffset = readLogSize(logPath);
		const logFd = openSync(logPath, "a", 0o600);
		try {
			const [command, ...args] = options.spawnCommand;
			if (command === undefined) {
				throw new Error("spawnCommand is empty");
			}
			child = spawnImpl(command, args, {
				detached: true,
				stdio: ["ignore", logFd, logFd],
				env: { ...env } as NodeJS.ProcessEnv,
			});
			child.once("exit", (code, signal) => {
				childState.exit = { code, signal };
			});
			child.unref();
		} finally {
			closeSync(logFd);
		}
	}

	const deadline = now() + startTimeoutMs;

	for (;;) {
		const discovery = readDaemonDiscovery(options.paths.profileDir);
		if (discovery.status === "insecure") {
			return {
				status: "error",
				code: "discovery_insecure",
				exitCode: 1,
				message: `insecure daemon discovery: ${discovery.reason}`,
			};
		}
		if (discovery.status === "ok") {
			const health = await fetchHealth(discovery.record.port, fetchImpl);
			if (health !== null && health.instanceId === discovery.record.instanceId) {
				if (health.protocolVersion !== PROTOCOL_VERSION) {
					return {
						status: "error",
						code: "protocol_mismatch",
						exitCode: 4,
						message: `protocol_mismatch: client requires ${PROTOCOL_VERSION}, daemon reports ${health.protocolVersion}`,
						clientProtocolVersion: PROTOCOL_VERSION,
						daemonProtocolVersion: health.protocolVersion,
					};
				}
				return {
					status: "ok",
					attached: child === null,
					record: discovery.record,
				};
			}
			if (!spawned) {
				spawnServe();
			}
		} else if (!spawned) {
			spawnServe();
		}

		if (childState.exit !== null) {
			const exit = childState.exit;
			if (exit.code === 3) {
				// Another daemon holds the lock and is starting; keep polling.
				childState.exit = null;
				child = null;
			} else {
				const reason = readLogReason(logPath, logOffset);
				const detail =
					exit.code === null ? `signal ${exit.signal ?? "unknown"}` : `code ${exit.code}`;
				return {
					status: "error",
					code: reason ?? "serve_failed",
					exitCode: 1,
					message: `daemon serve exited with ${detail}: ${reason ?? "serve_failed"}; log: ${logPath}`,
					logPath,
				};
			}
		}

		if (now() >= deadline) {
			return {
				status: "error",
				code: "daemon_start_timeout",
				exitCode: 1,
				message: `daemon_start_timeout after ${startTimeoutMs}ms; log: ${logPath}`,
				logPath,
			};
		}
		await sleep(pollIntervalMs);
	}
}
