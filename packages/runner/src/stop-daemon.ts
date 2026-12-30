import { HealthResponseSchema, type DiscoveryRecord } from "@aurora/contracts";
import { readDaemonDiscovery } from "./discovery";
import type { AuroraPaths } from "./paths";

export type StopDaemonOptions = {
	readonly paths: AuroraPaths;
	readonly force?: boolean;
	readonly waitTimeoutMs?: number;
	readonly pollIntervalMs?: number;
	readonly fetchImpl?: typeof fetch;
};

export type StopDaemonResult =
	| { readonly status: "stopped" }
	| { readonly status: "not_running" }
	| { readonly status: "refused"; readonly activeRuns: number }
	| { readonly status: "unreachable"; readonly detail: string }
	| { readonly status: "timeout" };

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

async function healthMatches(
	record: DiscoveryRecord,
	fetchImpl: typeof fetch,
): Promise<boolean> {
	try {
		const response = await fetchImpl(`http://127.0.0.1:${record.port}/api/health`, {
			signal: AbortSignal.timeout(1000),
		});
		if (response.status !== 200) {
			return false;
		}
		const parsed = HealthResponseSchema.safeParse(await response.json());
		return parsed.success && parsed.data.instanceId === record.instanceId;
	} catch {
		return false;
	}
}

export async function stopDaemon(options: StopDaemonOptions): Promise<StopDaemonResult> {
	const fetchImpl = options.fetchImpl ?? fetch;
	const waitTimeoutMs = options.waitTimeoutMs ?? 15000;
	const pollIntervalMs = options.pollIntervalMs ?? 25;

	const discovery = readDaemonDiscovery(options.paths.profileDir);
	if (discovery.status === "missing") {
		return { status: "not_running" };
	}
	if (discovery.status === "invalid") {
		return {
			status: "unreachable",
			detail: `discovery_invalid: ${discovery.reason}`,
		};
	}
	if (discovery.status === "insecure") {
		return { status: "unreachable", detail: `discovery_insecure: ${discovery.reason}` };
	}

	const record = discovery.record;
	if (!(await healthMatches(record, fetchImpl))) {
		if (!pidAlive(record.pid)) {
			return { status: "not_running" };
		}
		return {
			status: "unreachable",
			detail: "daemon health check failed or instance mismatch",
		};
	}
	let response: Response;
	try {
		response = await fetchImpl(`http://127.0.0.1:${record.port}/api/daemon/stop`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${record.token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(options.force === true ? { force: true } : {}),
			signal: AbortSignal.timeout(5000),
		});
	} catch {
		if (!pidAlive(record.pid)) {
			return { status: "not_running" };
		}
		return { status: "unreachable", detail: "stop request failed" };
	}

	if (response.status === 409) {
		let activeRuns = 0;
		try {
			const body = (await response.json()) as { activeRuns?: unknown };
			if (typeof body.activeRuns === "number") {
				activeRuns = body.activeRuns;
			}
		} catch {
			// Keep the zero count when the refusal body is unreadable.
		}
		return { status: "refused", activeRuns };
	}
	if (response.status !== 200) {
		return { status: "unreachable", detail: `stop returned ${response.status}` };
	}

	const deadline = Date.now() + waitTimeoutMs;
	while (pidAlive(record.pid)) {
		if (Date.now() >= deadline) {
			return { status: "timeout" };
		}
		await sleep(pollIntervalMs);
	}
	return { status: "stopped" };
}
