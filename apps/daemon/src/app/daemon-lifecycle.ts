import { DEFAULT_DAEMON_PORT, PROTOCOL_VERSION, StopRequestSchema } from "@aurora/contracts";
import { join } from "node:path";
import type { AuroraPaths } from "@aurora/runner";
import { sanitizeMessage } from "../shared/errors";
import {
	createAdmissionGate,
	createRequestHandler,
	errorResponse,
	jsonResponse,
	type AdmissionGate,
	type RouteDefinition,
} from "../shared/http";
import { newInstanceId, newToken } from "../shared/ids";
import {
	closeStore,
	openStore,
	runMigrations,
	StoreStartupError,
	validateMigrations,
	type Migration,
	type Store,
} from "../shared/store";
import {
	acquireProfileLock,
	ensureProfileDir,
	publishDiscovery,
	removeOwnDiscovery,
	type ProfileLock,
} from "./discovery";

export class DaemonStartupError extends Error {
	readonly code: string;
	readonly exitCode: number;

	constructor(code: string, message: string, exitCode: number) {
		super(message);
		this.name = "DaemonStartupError";
		this.code = code;
		this.exitCode = exitCode;
	}
}

export type DaemonLogger = (line: string) => void;

export type ShutdownHook = (deadlineMs: number) => void | Promise<void>;

export type SupervisedChild = {
	readonly exitCode: number | null;
	readonly signalCode?: NodeJS.Signals | null;
	kill(signal?: NodeJS.Signals | number): boolean;
	once?(event: "exit", listener: () => void): unknown;
};

export type DaemonPrepareContext = {
	readonly store: Store;
	readonly admission: AdmissionGate;
	readonly paths: AuroraPaths;
	readonly profileDir: string;
	readonly logger: DaemonLogger;
	readonly now: () => Date;
	readonly instanceId: string;
	readonly token: string;
	registerShutdownHook(hook: ShutdownHook): void;
	superviseChild(child: SupervisedChild): void;
};

export type DaemonRedaction = {
	readonly redactText: (text: string) => string;
	readonly redactValue: (value: unknown) => unknown;
};

export type DaemonPrepared = {
	readonly routes?: readonly RouteDefinition[];
	readonly redaction?: DaemonRedaction;
	readonly onListening?: () => void;
	readonly onShutdownFence?: () => void;
};

export type AllowedHostsOption =
	| readonly string[]
	| ((port: number) => readonly string[]);

export type StartDaemonOptions = {
	readonly paths: AuroraPaths;
	readonly migrations?: readonly Migration[];
	readonly recoveryHooks?: readonly ((store: Store) => void)[];
	readonly prepare?: (context: DaemonPrepareContext) => DaemonPrepared | void;
	readonly port?: number;
	readonly allowedHosts?: AllowedHostsOption;
	readonly allowedOrigins?: readonly string[];
	readonly drainTimeoutMs?: number;
	readonly childKillGraceMs?: number;
	readonly logger?: DaemonLogger;
	readonly now?: () => Date;
	readonly instanceId?: string;
	readonly token?: string;
	readonly installSignalHandlers?: boolean;
};

export type StopDecision = {
	readonly accepted: boolean;
	readonly activeRuns: number;
};

export type DaemonHandle = {
	readonly instanceId: string;
	readonly token: string;
	readonly port: number;
	readonly pid: number;
	readonly hostname: string;
	readonly paths: AuroraPaths;
	readonly profileDir: string;
	readonly store: Store;
	readonly admission: AdmissionGate;
	readonly whenStopped: Promise<void>;
	readonly stopping: boolean;
	requestStop(force: boolean): StopDecision;
	registerProbe(name: string, probe: () => number, options?: { readonly blocksStop?: boolean }): () => void;
	registerShutdownHook(hook: ShutdownHook): void;
	superviseChild(child: SupervisedChild): void;
};

const DEFAULT_DRAIN_TIMEOUT_MS = 10000;
const DEFAULT_CHILD_KILL_GRACE_MS = 2000;

export function resolveDaemonPort(env: Record<string, string | undefined> = process.env): number {
	const raw = env.AURORA_PORT;
	if (raw === undefined || raw === "") {
		return DEFAULT_DAEMON_PORT;
	}
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new DaemonStartupError("invalid_port", `invalid AURORA_PORT ${raw}`, 1);
	}
	return port;
}

function defaultLogger(line: string): void {
	process.stderr.write(`${line}\n`);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function childExited(child: SupervisedChild): boolean {
	return child.exitCode !== null || (child.signalCode ?? null) !== null;
}

async function terminateChildren(
	children: ReadonlySet<SupervisedChild>,
	graceMs: number,
): Promise<void> {
	const live = [...children].filter((child) => !childExited(child));
	for (const child of live) {
		try {
			child.kill("SIGTERM");
		} catch {
			// A child that is already gone needs no signal.
		}
	}
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline && live.some((child) => !childExited(child))) {
		await delay(10);
	}
	for (const child of live) {
		if (!childExited(child)) {
			try {
				child.kill("SIGKILL");
			} catch {
				// The child exited between the check and the signal.
			}
		}
	}
	const killDeadline = Date.now() + 500;
	while (Date.now() < killDeadline && live.some((child) => !childExited(child))) {
		await delay(10);
	}
}

function isPortInUse(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false;
	}
	const record = error as { code?: unknown; message?: unknown; errno?: unknown };
	if (record.code === "EADDRINUSE" || record.errno === -48) {
		return true;
	}
	return typeof record.message === "string" && /EADDRINUSE|port.*in use/i.test(record.message);
}

export function startDaemon(options: StartDaemonOptions): DaemonHandle {
	const paths = options.paths;
	const now = options.now ?? (() => new Date());
	const logger = options.logger ?? defaultLogger;
	const instanceId = options.instanceId ?? newInstanceId();
	const token = options.token ?? newToken();
	const migrations = options.migrations ?? [];
	const requestedPort = options.port ?? DEFAULT_DAEMON_PORT;
	const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
	const childKillGraceMs = options.childKillGraceMs ?? DEFAULT_CHILD_KILL_GRACE_MS;

	let profileDir = "";
	let lock: ProfileLock | null = null;
	let store: Store | null = null;
	let server: ReturnType<typeof Bun.serve> | null = null;
	let published = false;
	let preparedFence: (() => void) | null = null;

	const shutdownHooks: ShutdownHook[] = [];
	const children = new Set<SupervisedChild>();
	const gate = createAdmissionGate();

	let stopping = false;
	let resolveStopped: (() => void) | null = null;
	const whenStopped = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});

	function registerShutdownHook(hook: ShutdownHook): void {
		shutdownHooks.push(hook);
	}

	function superviseChild(child: SupervisedChild): void {
		children.add(child);
		child.once?.("exit", () => {
			children.delete(child);
		});
	}

	function signalHandler(): void {
		decideStop(true);
	}

	function decideStop(force: boolean): StopDecision {
		const activeRuns = gate.activeRuns();
		if (!force && activeRuns > 0) {
			return { accepted: false, activeRuns };
		}
		if (!stopping) {
			stopping = true;
			gate.close();
			setTimeout(() => {
				void performShutdown();
			}, 0);
		}
		return { accepted: true, activeRuns };
	}

	async function performShutdown(): Promise<void> {
		try {
			const deadline = Date.now() + drainTimeoutMs;
			const drained = await gate.waitForTickets(deadline);
			if (!drained) {
				logger("drain_timeout");
			}
			for (const hook of Array.from(shutdownHooks)) {
				const remaining = Math.max(0, deadline - Date.now());
				try {
					await Promise.race([
						Promise.resolve().then(() => hook(deadline)),
						delay(remaining),
					]);
				} catch (error) {
					logger(`shutdown_hook_failed: ${sanitizeMessage(String(error))}`);
				}
			}
			try {
				preparedFence?.();
			} catch {
				// Fencing is best-effort before the store closes.
			}
			await terminateChildren(children, childKillGraceMs);
			if (server !== null) {
				try {
					server.stop(true);
				} catch {
					// The server may already be stopped.
				}
			}
			if (store !== null) {
				try {
					closeStore(store);
				} catch {
					// Continue closing the lock and discovery.
				}
			}
			if (published) {
				removeOwnDiscovery(profileDir, instanceId);
			}
			if (lock !== null) {
				lock.release();
			}
		} finally {
			if (options.installSignalHandlers !== false) {
				process.off("SIGTERM", signalHandler);
				process.off("SIGINT", signalHandler);
			}
			resolveStopped?.();
		}
	}

	try {
		profileDir = ensureProfileDir(paths.dataDir);
		lock = acquireProfileLock(profileDir);
		if (lock === null) {
			throw new DaemonStartupError(
				"lock_held",
				"another daemon holds the profile lock",
				3,
			);
		}

		try {
			validateMigrations(migrations);
		} catch (error) {
			if (error instanceof StoreStartupError) {
				throw new DaemonStartupError(error.code, error.message, 1);
			}
			throw error;
		}

		const latestVersion = migrations[migrations.length - 1]?.version ?? 0;
		const storePath = join(profileDir, "aurora.sqlite");
		try {
			store = openStore(storePath, latestVersion, { logger });
		} catch (error) {
			if (error instanceof StoreStartupError) {
				throw new DaemonStartupError(error.code, error.message, 1);
			}
			throw error;
		}

		try {
			runMigrations({ store, migrations, profileDir, instanceId, now });
		} catch (error) {
			if (error instanceof StoreStartupError) {
				throw new DaemonStartupError(error.code, error.message, 1);
			}
			throw error;
		}

		for (const hook of options.recoveryHooks ?? []) {
			hook(store);
		}

		const prepareContext: DaemonPrepareContext = {
			store,
			admission: gate,
			paths,
			profileDir,
			logger,
			now,
			instanceId,
			token,
			registerShutdownHook,
			superviseChild,
		};
		const prepared = options.prepare?.(prepareContext) ?? {};
		preparedFence = prepared.onShutdownFence ?? null;

		const startTimeMs = now().getTime();
		let handler: ReturnType<typeof createRequestHandler> | null = null;
		const allRoutes: RouteDefinition[] = [
			{
				method: "GET",
				path: "/api/health",
				auth: false,
				mutating: false,
				handler: () => {
					const uptimeMs = Math.max(0, Math.floor(now().getTime() - startTimeMs));
					return jsonResponse(200, {
						status: "ok",
						protocolVersion: PROTOCOL_VERSION,
						instanceId,
						pid: process.pid,
						uptimeMs,
						activeSessions: gate.probeValue("activeSessions"),
						pendingApprovals: gate.probeValue("pendingApprovals"),
					});
				},
			},
			{
				method: "POST",
				path: "/api/daemon/stop",
				auth: true,
				mutating: false,
				exemptFromAdmission: true,
				bodySchema: StopRequestSchema,
				handler: ({ body }) => {
					const request = body as { force?: boolean };
					const decision = decideStop(request.force === true);
					if (!decision.accepted) {
						return errorResponse(
							409,
							"active_work",
							"The daemon has active work; pass force to stop.",
							{ activeRuns: decision.activeRuns },
						);
					}
					return jsonResponse(200, {
						stopping: true,
						activeRuns: decision.activeRuns,
					});
				},
			},
			...(prepared.routes ?? []),
		];

		const guard = {
			allowedHosts: [] as string[],
			allowedOrigins: options.allowedOrigins ?? [],
		};
		handler = createRequestHandler({
			guard,
			gate,
			token,
			routes: allRoutes,
			redactText: prepared.redaction?.redactText,
			redactValue: prepared.redaction?.redactValue,
			onError: (error) => {
				const message = error instanceof Error ? error.message : String(error);
				const cleaned = sanitizeMessage(message);
				logger(`internal_error: ${prepared.redaction === undefined ? cleaned : prepared.redaction.redactText(cleaned)}`);
			},
		});
		const requestHandler = handler;

		const bunRoutes: Record<string, Partial<Record<string, (request: Request) => Promise<Response>>>> =
			{};
		for (const route of allRoutes) {
			const entry = bunRoutes[route.path] ?? {};
			entry[route.method] = (request) => requestHandler(request);
			bunRoutes[route.path] = entry;
		}

		try {
			server = Bun.serve({
				hostname: "127.0.0.1",
				port: requestedPort,
				idleTimeout: 10,
				maxRequestBodySize: 1048576,
				routes: bunRoutes as never,
				fetch: (request) => requestHandler(request),
			});
		} catch (error) {
			if (isPortInUse(error)) {
				throw new DaemonStartupError(
					"port_in_use",
					`port ${requestedPort} is already in use`,
					1,
				);
			}
			const message = error instanceof Error ? error.message : String(error);
			throw new DaemonStartupError("bind_failed", sanitizeMessage(message), 1);
		}

		const actualPort = server.port ?? requestedPort;
		guard.allowedHosts =
			typeof options.allowedHosts === "function"
				? [...options.allowedHosts(actualPort)]
				: options.allowedHosts !== undefined
					? [...options.allowedHosts]
					: [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`];

		publishDiscovery(profileDir, {
			instanceId,
			pid: process.pid,
			port: actualPort,
			protocolVersion: PROTOCOL_VERSION,
			token,
			startedAt: now().toISOString(),
		});
		published = true;
		try {
			prepared.onListening?.();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger(`startup_hook_failed: ${sanitizeMessage(message)}`);
		}

		if (options.installSignalHandlers !== false) {
			process.on("SIGTERM", signalHandler);
			process.on("SIGINT", signalHandler);
		}

		const finalStore = store;
		const handle: DaemonHandle = {
			instanceId,
			token,
			port: actualPort,
			pid: process.pid,
			hostname: "127.0.0.1",
			paths,
			profileDir,
			store: finalStore,
			admission: gate,
			whenStopped,
			get stopping() {
				return stopping;
			},
			requestStop: decideStop,
			registerProbe: (name, probe, probeOptions) =>
				gate.registerProbe(name, probe, probeOptions),
			registerShutdownHook,
			superviseChild,
		};
		return handle;
	} catch (error) {
		if (server !== null) {
			try {
				server.stop(true);
			} catch {
				// Ignore cleanup failures while reporting the original startup error.
			}
		}
		if (store !== null) {
			try {
				closeStore(store);
			} catch {
				// Ignore cleanup failures while reporting the original startup error.
			}
		}
		if (published) {
			removeOwnDiscovery(profileDir, instanceId);
		}
		if (lock !== null) {
			lock.release();
		}
		if (error instanceof DaemonStartupError) {
			throw error;
		}
		if (error instanceof StoreStartupError) {
			throw new DaemonStartupError(error.code, error.message, 1);
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new DaemonStartupError("startup_failed", sanitizeMessage(message), 1);
	}
}
