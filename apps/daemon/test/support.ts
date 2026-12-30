import { spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

export const daemonRoot = fileURLToPath(new URL("..", import.meta.url));
export const cliPath = fileURLToPath(new URL("../src/app/cli.ts", import.meta.url));

export function testRoot(): string {
	const root = process.env.AURORA_TEST_ROOT;
	if (root === undefined) {
		throw new Error("AURORA_TEST_ROOT is not set");
	}
	return root;
}

export function resolveTestPath(...segments: string[]): string {
	return `${testRoot()}/${segments.join("/")}`;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor<T>(
	predicate: () => T | Promise<T>,
	timeoutMs = 5000,
	intervalMs = 20,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await predicate();
		if (value) {
			return value;
		}
		if (Date.now() >= deadline) {
			throw new Error(`timed out after ${timeoutMs}ms`);
		}
		await sleep(intervalMs);
	}
}

export type CliResult = {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
};

export function runCli(
	args: readonly string[],
	options: {
		readonly env?: Record<string, string | undefined>;
		readonly timeoutMs?: number;
	} = {},
): Promise<CliResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [cliPath, ...args], {
			env: { ...process.env, ...options.env },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new Error(`cli timed out: ${args.join(" ")}`));
		}, options.timeoutMs ?? 20000);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("exit", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr });
		});
	});
}

export function rawHttp(port: number, raw: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: "127.0.0.1", port }, () => {
			socket.write(raw);
		});
		let data = "";
		socket.on("data", (chunk) => {
			data += String(chunk);
		});
		socket.on("end", () => resolve(data));
		socket.on("error", reject);
		socket.setTimeout(5000, () => {
			socket.destroy();
			reject(new Error("raw http timed out"));
		});
	});
}

export function parseRawHttp(raw: string): { status: number; body: string } {
	const separator = raw.indexOf("\r\n\r\n");
	const head = separator === -1 ? raw : raw.slice(0, separator);
	const body = separator === -1 ? "" : raw.slice(separator + 4);
	const statusLine = head.split("\r\n")[0] ?? "";
	const status = Number(statusLine.split(" ")[1] ?? 0);
	return { status, body };
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export async function waitForPidExit(pid: number, timeoutMs = 5000): Promise<void> {
	await waitFor(() => !isPidAlive(pid), timeoutMs, 20);
}

export async function fetchFreePort(): Promise<number> {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
	const port = server.port ?? 0;
	server.stop(true);
	return port;
}

export async function stopFixtureDaemon(port: number, token: string): Promise<void> {
	try {
		await fetch(`http://127.0.0.1:${port}/api/daemon/stop`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ force: true }),
			signal: AbortSignal.timeout(2000),
		});
	} catch {
		// The test cleans up by pid if the request failed.
	}
}
