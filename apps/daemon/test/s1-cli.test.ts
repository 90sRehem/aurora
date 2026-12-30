import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	ensureDaemon,
	readDaemonDiscovery,
	resolveAuroraPaths,
	type AuroraPaths,
} from "@aurora/runner";
import { resolveDaemonPort, startDaemon } from "../src/app/daemon-lifecycle";
import { acquireProfileLock } from "../src/app/discovery";
import {
	cliPath,
	daemonRoot,
	fetchFreePort,
	isPidAlive,
	runCli,
	sleep,
	testRoot,
	waitFor,
	waitForPidExit,
} from "./support";

type ParsedStart = { instanceId: string; pid: number; port: number };

function parseStartOutput(stdout: string): ParsedStart {
	const instanceId = /instanceId=([^\s]+)/.exec(stdout)?.[1];
	const pid = /pid=(\d+)/.exec(stdout)?.[1];
	const port = /port=(\d+)/.exec(stdout)?.[1];
	if (instanceId === undefined || pid === undefined || port === undefined) {
		throw new Error(`could not parse start output: ${stdout}`);
	}
	return { instanceId, pid: Number(pid), port: Number(port) };
}

function cliEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
		if (value !== undefined) {
			env[key] = value;
		}
	}
	return env;
}

async function forceStopRecord(record: {
	port: number;
	token: string;
	pid: number;
}): Promise<void> {
	try {
		await fetch(`http://127.0.0.1:${record.port}/api/daemon/stop`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${record.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ force: true }),
			signal: AbortSignal.timeout(2000),
		});
	} catch {
		// Cleanup continues with the pid check.
	}
	await waitFor(() => !isPidAlive(record.pid), 5000, 20).catch(() => {});
	try {
		process.kill(record.pid, "SIGKILL");
	} catch {
		// Already gone.
	}
}

async function stopRunningDaemon(env: Record<string, string>): Promise<void> {
	const paths = resolveAuroraPaths(env);
	const discovery = readDaemonDiscovery(paths.profileDir);
	if (discovery.status === "ok") {
		await forceStopRecord(discovery.record);
	}
}

describe("daemon CLI lifecycle", () => {
	test("start, attach, status, stop and not-running behavior", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({ AURORA_PORT: String(port) });
		const started = await runCli(["daemon", "start"], { env });
		expect(started.code).toBe(0);
		const first = parseStartOutput(started.stdout);
		expect(first.port).toBe(port);
		expect(isPidAlive(first.pid)).toBe(true);

		const paths = resolveAuroraPaths(env);
		const discovery = readDaemonDiscovery(paths.profileDir);
		expect(discovery.status).toBe("ok");
		if (discovery.status !== "ok") {
			throw new Error("expected discovery");
		}
		const record = discovery.record;
		expect(record.instanceId).toBe(first.instanceId);
		expect(record.pid).toBe(first.pid);

		const second = await runCli(["daemon", "start"], { env });
		expect(second.code).toBe(0);
		const attached = parseStartOutput(second.stdout);
		expect(attached.instanceId).toBe(first.instanceId);
		expect(attached.pid).toBe(first.pid);
		expect(second.stdout).not.toContain(record.token);
		expect(started.stdout).not.toContain(record.token);

		const cmdline = readFileSync(`/proc/${record.pid}/cmdline`, "utf8");
		const environ = readFileSync(`/proc/${record.pid}/environ`, "utf8");
		expect(cmdline).not.toContain(record.token);
		expect(environ).not.toContain(record.token);
		const logPath = join(paths.stateDir, "daemon.log");
		expect(readFileSync(logPath, "utf8")).not.toContain(record.token);

		const status = await runCli(["daemon", "status"], { env });
		expect(status.code).toBe(0);
		expect(status.stdout).toContain(first.instanceId);

		const stopped = await runCli(["daemon", "stop"], { env });
		expect(stopped.code).toBe(0);
		await waitForPidExit(record.pid, 5000);
		expect(existsSync(join(paths.profileDir, "daemon.json"))).toBe(false);
		const lock = acquireProfileLock(paths.profileDir);
		expect(lock).not.toBeNull();
		lock?.release();

		const notRunning = await runCli(["daemon", "stop"], { env });
		expect(notRunning.code).toBe(0);
		expect(notRunning.stdout.trim()).toBe("not running");
		const statusAfter = await runCli(["daemon", "status"], { env });
		expect(statusAfter.code).toBe(2);
	});

	test("stale discovery is replaced when the referenced daemon does not answer", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({ AURORA_PORT: String(port) });
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		writeFileSync(
			join(profileDir, "daemon.json"),
			JSON.stringify({
				instanceId: "stale-instance",
				pid: 999999,
				port: 1,
				protocolVersion: 1,
				token: "stale-token",
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		try {
			const started = await runCli(["daemon", "start"], { env });
			expect(started.code).toBe(0);
			const parsed = parseStartOutput(started.stdout);
			expect(parsed.instanceId).not.toBe("stale-instance");
			const discovery = readDaemonDiscovery(paths.profileDir);
			expect(discovery.status).toBe("ok");
			if (discovery.status === "ok") {
				expect(discovery.record.instanceId).toBe(parsed.instanceId);
			}
		} finally {
			await stopRunningDaemon(env);
		}
	});

	test("closing the client process group with SIGHUP leaves the daemon running", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({ AURORA_PORT: String(port) });
		const child = spawn(
			"/bin/sh",
			["-c", `"${process.execPath}" "${cliPath}" daemon start && sleep 100`],
			{
				detached: true,
				env,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const groupPid = child.pid;
		if (groupPid === undefined) {
			throw new Error("shell child did not start");
		}
		let stdout = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		try {
			await waitFor(() => /instanceId=/.test(stdout), 15000, 20);
			const parsed = parseStartOutput(stdout);
			process.kill(-groupPid, "SIGHUP");
			await sleep(200);
			expect(isPidAlive(parsed.pid)).toBe(true);
			const health = await fetch(`http://127.0.0.1:${parsed.port}/api/health`);
			expect(health.status).toBe(200);
		} finally {
			try {
				process.kill(-groupPid, "SIGKILL");
			} catch {
				// The shell may already be gone.
			}
			await stopRunningDaemon(env);
		}
	});

	test("two concurrent starts end with one daemon and both clients naming it", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({ AURORA_PORT: String(port) });
		try {
			const [left, right] = await Promise.all([
				runCli(["daemon", "start"], { env, timeoutMs: 20000 }),
				runCli(["daemon", "start"], { env, timeoutMs: 20000 }),
			]);
			expect(left.code).toBe(0);
			expect(right.code).toBe(0);
			const leftStart = parseStartOutput(left.stdout);
			const rightStart = parseStartOutput(right.stdout);
			expect(leftStart.instanceId).toBe(rightStart.instanceId);
			expect(leftStart.pid).toBe(rightStart.pid);
			const health = (await (
				await fetch(`http://127.0.0.1:${port}/api/health`)
			).json()) as { instanceId: string };
			expect(health.instanceId).toBe(leftStart.instanceId);
		} finally {
			await stopRunningDaemon(env);
		}
	});

	test("a pre-seeded error line in daemon.log does not hide the new port_in_use failure", async () => {
		const port = await fetchFreePort();
		const foreignServer = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: () => Response.json({ status: "ok" }),
		});
		const env = cliEnv({
			AURORA_PORT: String(port),
			AURORA_DATA_DIR: join(testRoot(), "seeded-log-data"),
			AURORA_STATE_DIR: join(testRoot(), "seeded-log-state"),
		});
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.stateDir, { recursive: true });
		writeFileSync(
			join(paths.stateDir, "daemon.log"),
			"error lock_held: another daemon holds the profile lock\n",
			{ mode: 0o600 },
		);
		try {
			const result = await runCli(["daemon", "start"], { env, timeoutMs: 15000 });
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("port_in_use");
			expect(result.stderr).not.toContain("lock_held");
		} finally {
			foreignServer.stop(true);
		}
	});

	test("a stale daemon.json with a dead pid stops as not running", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({
			AURORA_DATA_DIR: join(testRoot(), "stale-stop-data"),
			AURORA_STATE_DIR: join(testRoot(), "stale-stop-state"),
		});
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		writeFileSync(
			join(profileDir, "daemon.json"),
			JSON.stringify({
				instanceId: "stale-dead",
				pid: 999999,
				port,
				protocolVersion: 1,
				token: "stale-token",
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		const result = await runCli(["daemon", "stop"], { env, timeoutMs: 10000 });
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toBe("not running");
	});

	test("stop refuses to send the bearer to a foreign listener with a different instanceId", async () => {
		const port = await fetchFreePort();
		let stopRequests = 0;
		const foreignServer = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: (request) => {
				if (request.method === "POST") {
					stopRequests += 1;
					return Response.json({ stopping: true, activeRuns: 0 });
				}
				return Response.json({
					status: "ok",
					protocolVersion: 1,
					instanceId: "foreign-instance",
					pid: process.pid,
					uptimeMs: 1,
					activeSessions: 0,
					pendingApprovals: 0,
				});
			},
		});
		const env = cliEnv({
			AURORA_DATA_DIR: join(testRoot(), "foreign-stop-data"),
			AURORA_STATE_DIR: join(testRoot(), "foreign-stop-state"),
		});
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		writeFileSync(
			join(profileDir, "daemon.json"),
			JSON.stringify({
				instanceId: "expected-instance",
				pid: process.pid,
				port,
				protocolVersion: 1,
				token: "expected-token",
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		try {
			const result = await runCli(["daemon", "stop"], { env, timeoutMs: 10000 });
			expect(result.code).toBe(2);
			expect(result.stderr).toContain("unreachable");
			expect(stopRequests).toBe(0);
		} finally {
			foreignServer.stop(true);
		}
	});

	test("stop reports an invalid discovery record as an error", async () => {
		const env = cliEnv({
			AURORA_DATA_DIR: join(testRoot(), "invalid-stop-data"),
			AURORA_STATE_DIR: join(testRoot(), "invalid-stop-state"),
		});
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		writeFileSync(join(profileDir, "daemon.json"), "{not json", { mode: 0o600 });
		const result = await runCli(["daemon", "stop"], { env, timeoutMs: 10000 });
		expect(result.code).toBe(2);
		expect(result.stderr).toContain("discovery_invalid");
	});

	test("a foreign listener on the port makes serve exit port_in_use and leaves foreign discovery alone", async () => {
		const port = await fetchFreePort();
		const foreignServer = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: () =>
				Response.json({
					status: "ok",
					protocolVersion: 1,
					instanceId: "foreign-instance",
					pid: process.pid,
					uptimeMs: 1,
					activeSessions: 0,
					pendingApprovals: 0,
				}),
		});
		const env = cliEnv({ AURORA_PORT: String(port) });
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		const stale = {
			instanceId: "stale-instance",
			pid: 999999,
			port,
			protocolVersion: 1,
			token: "stale-token",
			startedAt: new Date().toISOString(),
		};
		const discoveryPath = join(profileDir, "daemon.json");
		writeFileSync(discoveryPath, JSON.stringify(stale), { mode: 0o600 });
		try {
			const result = await runCli(["daemon", "start"], { env, timeoutMs: 15000 });
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("port_in_use");
			expect(result.stderr).toContain(join(paths.stateDir, "daemon.log"));
			expect(JSON.parse(readFileSync(discoveryPath, "utf8"))).toEqual(stale);
			const lock = acquireProfileLock(profileDir);
			expect(lock).not.toBeNull();
			lock?.release();
		} finally {
			foreignServer.stop(true);
		}
	});

	test("protocol mismatch exits 4 naming both versions and never signals the daemon", async () => {
		const port = await fetchFreePort();
		const foreignServer = Bun.serve({
			hostname: "127.0.0.1",
			port,
			fetch: () =>
				Response.json({
					status: "ok",
					protocolVersion: 1,
					instanceId: "proto-instance",
					pid: process.pid,
					uptimeMs: 1,
					activeSessions: 0,
					pendingApprovals: 0,
				}),
		});
		const env = cliEnv({ AURORA_PORT: String(port) });
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		writeFileSync(
			join(profileDir, "daemon.json"),
			JSON.stringify({
				instanceId: "proto-instance",
				pid: process.pid,
				port,
				protocolVersion: 1,
				token: "proto-token",
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		try {
			const result = await runCli(["daemon", "start"], { env, timeoutMs: 10000 });
			expect(result.code).toBe(4);
			expect(result.stderr).toContain("protocol_mismatch");
			expect(result.stderr).toContain("1");
			expect(result.stderr).toContain("2");
			const stillUp = await fetch(`http://127.0.0.1:${port}/api/health`);
			expect(stillUp.status).toBe(200);
		} finally {
			foreignServer.stop(true);
		}
	});

	test("an insecure discovery file exits discovery_insecure", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({ AURORA_PORT: String(port) });
		const paths = resolveAuroraPaths(env);
		mkdirSync(paths.dataDir, { recursive: true });
		const profileDir = realpathSync(paths.dataDir);
		const discoveryPath = join(profileDir, "daemon.json");
		writeFileSync(
			discoveryPath,
			JSON.stringify({
				instanceId: "x",
				pid: 1,
				port: 1,
				protocolVersion: 1,
				token: "t",
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o644 },
		);
		const result = await runCli(["daemon", "start"], { env, timeoutMs: 5000 });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("discovery_insecure");

		const wrongOwner = readDaemonDiscovery(profileDir, {
			ownerUid: (process.getuid?.() ?? 0) + 1,
		});
		expect(wrongOwner.status).toBe("insecure");

		symlinkSync(discoveryPath, join(profileDir, "daemon-link.json"));
		const { renameSync } = await import("node:fs");
		renameSync(join(profileDir, "daemon-link.json"), discoveryPath);
		const symlinked = readDaemonDiscovery(profileDir);
		expect(symlinked.status).toBe("insecure");
	});

	test("a slow fixture migration blocks startup and the first authenticated request sees it", async () => {
		const port = await fetchFreePort();
		const dataDir = join(testRoot(), "slow-data");
		const stateDir = join(testRoot(), "slow-state");
		const env = cliEnv({
			AURORA_PORT: String(port),
			AURORA_DATA_DIR: dataDir,
			AURORA_STATE_DIR: stateDir,
		});
		const paths = resolveAuroraPaths(env);
		const fixture = join(daemonRoot, "test/fixtures/s1-slow-serve.ts");
		const firstPromise = ensureDaemon({
			paths,
			spawnCommand: [process.execPath, fixture],
			env,
			startTimeoutMs: 250,
			pollIntervalMs: 25,
		});
		await sleep(80);
		let refused = false;
		try {
			await fetch(`http://127.0.0.1:${port}/api/health`, {
				signal: AbortSignal.timeout(300),
			});
		} catch {
			refused = true;
		}
		expect(refused).toBe(true);
		const first = await firstPromise;
		expect(first.status).toBe("error");
		if (first.status === "error") {
			expect(first.code).toBe("daemon_start_timeout");
			expect(first.exitCode).toBe(1);
		}

		const startedAt = Date.now();
		const second = await ensureDaemon({
			paths,
			spawnCommand: [process.execPath, fixture],
			env,
			startTimeoutMs: 15000,
			pollIntervalMs: 25,
		});
		expect(second.status).toBe("ok");
		if (second.status !== "ok") {
			throw new Error("expected second start to succeed");
		}
		expect(Date.now() - startedAt).toBeGreaterThan(500);
		const schema = await fetch(`http://127.0.0.1:${port}/api/fixture/schema`, {
			headers: { authorization: `Bearer ${second.record.token}` },
		});
		expect(schema.status).toBe(200);
		const body = (await schema.json()) as { tables: string[] };
		expect(body.tables).toContain("fixture_schema");
		await forceStopRecord(second.record);
	});

	test("schema_too_new exits 1 and leaves the store byte-identical", async () => {
		const port = await fetchFreePort();
		const dataDir = join(testRoot(), "too-new-data");
		mkdirSync(dataDir, { recursive: true });
		const profileDir = realpathSync(dataDir);
		const storePath = join(profileDir, "aurora.sqlite");
		const raw = new Database(storePath, { create: true });
		raw.exec("PRAGMA user_version = 999;");
		raw.close();
		const before = readFileSync(storePath);
		const env = cliEnv({ AURORA_DATA_DIR: profileDir, AURORA_PORT: String(port) });
		const result = await runCli(["daemon", "serve"], { env, timeoutMs: 10000 });
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("schema_too_new");
		expect(readFileSync(storePath).equals(before)).toBe(true);
		expect(existsSync(join(profileDir, "daemon.json"))).toBe(false);
		const lock = acquireProfileLock(profileDir);
		expect(lock).not.toBeNull();
		lock?.release();
	});

	test("a non-contiguous migration list refuses to start naming the missing version", () => {
		const env = cliEnv({ AURORA_DATA_DIR: join(testRoot(), "gap-data") });
		const paths: AuroraPaths = resolveAuroraPaths(env);
		expect(() =>
			startDaemon({
				paths,
				port: 0,
				installSignalHandlers: false,
				migrations: [
					{ version: 1, name: "a", statements: [] },
					{ version: 2, name: "b", statements: [] },
					{ version: 4, name: "d", statements: [] },
				],
			}),
		).toThrow(/3/);
		expect(existsSync(join(paths.dataDir, "daemon.json"))).toBe(false);
		const lock = acquireProfileLock(realpathSync(paths.dataDir));
		expect(lock).not.toBeNull();
		lock?.release();
	});

	test("stop refuses with active_work unless forced, then waits for exit", async () => {
		const port = await fetchFreePort();
		const env = cliEnv({
			AURORA_PORT: String(port),
			AURORA_DATA_DIR: join(testRoot(), "probe-data"),
			AURORA_STATE_DIR: join(testRoot(), "probe-state"),
		});
		const paths = resolveAuroraPaths(env);
		const fixture = join(daemonRoot, "test/fixtures/s1-probe-serve.ts");
		const started = await ensureDaemon({
			paths,
			spawnCommand: [process.execPath, fixture],
			env,
			startTimeoutMs: 10000,
			pollIntervalMs: 25,
		});
		expect(started.status).toBe("ok");
		if (started.status !== "ok") {
			throw new Error("probe fixture failed to start");
		}
		const record = started.record;
		const health = (await (
			await fetch(`http://127.0.0.1:${port}/api/health`)
		).json()) as { activeSessions: number };
		expect(health.activeSessions).toBe(1);

		const refused = await runCli(["daemon", "stop"], { env, timeoutMs: 10000 });
		expect(refused.code).toBe(1);
		expect(refused.stderr).toContain("active_work");
		expect(isPidAlive(record.pid)).toBe(true);

		const forced = await runCli(["daemon", "stop", "--force"], { env, timeoutMs: 10000 });
		expect(forced.code).toBe(0);
		await waitForPidExit(record.pid, 5000);
		expect(existsSync(join(paths.profileDir, "daemon.json"))).toBe(false);
	});

	test("SIGTERM and SIGINT force a clean exit 0 with discovery removed", async () => {
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			const port = await fetchFreePort();
			const env = cliEnv({
				AURORA_PORT: String(port),
				AURORA_DATA_DIR: join(testRoot(), `signal-data-${signal}`),
				AURORA_STATE_DIR: join(testRoot(), `signal-state-${signal}`),
			});
			const paths = resolveAuroraPaths(env);
			const child = spawn(process.execPath, [cliPath, "daemon", "serve"], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let exited = false;
			const exitPromise = new Promise<number | null>((resolve) => {
				child.once("exit", (code) => {
					exited = true;
					resolve(code);
				});
			});
			try {
				await waitFor(() => {
					const discovery = readDaemonDiscovery(paths.profileDir);
					return discovery.status === "ok";
				}, 5000, 20);
				const health = await fetch(`http://127.0.0.1:${port}/api/health`);
				expect(health.status).toBe(200);
				child.kill(signal);
				const code = await exitPromise;
				expect(exited).toBe(true);
				expect(code).toBe(0);
				expect(existsSync(join(paths.profileDir, "daemon.json"))).toBe(false);
				const lock = acquireProfileLock(paths.profileDir);
				expect(lock).not.toBeNull();
				lock?.release();
			} finally {
				if (!exited) {
					child.kill("SIGKILL");
				}
			}
		}
	});
});

// Keep the port parser covered when resolveDaemonPort is imported in tests that override env.
test("resolveDaemonPort validates AURORA_PORT and defaults to 47615", () => {
	expect(resolveDaemonPort({})).toBe(47615);
	expect(resolveDaemonPort({ AURORA_PORT: "1234" })).toBe(1234);
	expect(() => resolveDaemonPort({ AURORA_PORT: "not-a-port" })).toThrow();
});
