import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createComposedPrepare, composedMigrations, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { sanitizedGitEnv } from "../src/shared/git";
import { testRoot, waitFor } from "./support";

function makeRepo(): string {
	const path = join(testRoot(), `s6-http-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	const run = (args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: path,
			env: sanitizedGitEnv(process.env),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) {
			throw new Error(result.stderr);
		}
	};
	run(["init", "-q"]);
	run([
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"--allow-empty",
		"-q",
		"-m",
		"init",
	]);
	return realpathSync(path);
}

type SseBody = {
	getReader(): {
		read(): Promise<{ done: boolean; value?: Uint8Array }>;
		cancel(): Promise<void>;
	};
};

class SseReader {
	readonly #reader: ReturnType<SseBody["getReader"]>;
	#buffer = "";

	constructor(body: SseBody) {
		this.#reader = body.getReader();
	}

	async next(timeoutMs = 4000): Promise<{ event: string; json: Record<string, unknown> }> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const sep = this.#buffer.indexOf("\n\n");
			if (sep !== -1) {
				const block = this.#buffer.slice(0, sep);
				this.#buffer = this.#buffer.slice(sep + 2);
				let event = "message";
				const data: string[] = [];
				for (const line of block.split("\n")) {
					if (line.startsWith("event:")) event = line.slice(6).trim();
					else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
				}
				if (data.length === 0) continue;
				const json = JSON.parse(data.join("\n")) as Record<string, unknown>;
				return { event, json };
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error("timed out waiting for SSE");
			const result = await Promise.race([
				this.#reader.read(),
				new Promise<{ done: true; value: undefined }>((resolve) =>
					setTimeout(() => resolve({ done: true, value: undefined }), remaining),
				),
			]);
			if (result.done) throw new Error("stream closed");
			this.#buffer += new TextDecoder().decode(result.value);
		}
	}

	async cancel(): Promise<void> {
		await this.#reader.cancel();
	}
}

describe("S6 approval HTTP surface and health", () => {
	test("creates, lists, streams and resolves approvals over HTTP", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s6-http-data"),
		});
		mkdirSync(join(paths.piAuthPath, ".."), { recursive: true, mode: 0o700 });
		chmodSync(join(paths.piAuthPath, ".."), 0o700);
		writeFileSync(
			paths.piAuthPath,
			JSON.stringify({ faux: { type: "api_key", key: "CANARY_FAKE_KEY_123456" } }),
			{ mode: 0o600 },
		);
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("write", { path: "welcome.txt", content: "hi" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("done"),
		]);
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			recoveryHooks: composedRecoveryHooks(),
			prepare: createComposedPrepare({
				registerProviders: (models) => {
					models.setProvider(faux.provider);
				},
			}),
		});
		const abort = new AbortController();
		try {
			const headers = { authorization: `Bearer ${daemon.token}`, "content-type": "application/json" };
			const post = (path: string, body: unknown) =>
				fetch(`http://127.0.0.1:${daemon.port}${path}`, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
				});
			const repo = makeRepo();
			const project = (await (
				await post("/api/projects", { name: "s6-http", rootPath: repo })
			).json()) as { project: { id: string } };
			const session = (await (
				await post("/api/sessions", {
					projectId: project.project.id,
					modelRef: "faux/faux-1",
				})
			).json()) as { session: { id: string } };

			const eventResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals/events`, {
				headers: { authorization: `Bearer ${daemon.token}` },
				signal: abort.signal,
			});
			expect(eventResponse.status).toBe(200);
			expect(eventResponse.headers.get("content-type")).toBe("text/event-stream");
			expect(eventResponse.headers.get("cache-control")).toBe("no-store");
			const reader = new SseReader(eventResponse.body as unknown as SseBody);
			const snapshot = await reader.next();
			expect(snapshot.event).toBe("snapshot");
			expect(snapshot.json).toMatchObject({ approvals: [], pendingCount: 0, rev: 0 });

			const badQuery = await fetch(
				`http://127.0.0.1:${daemon.port}/api/approvals/events?x=1`,
				{ headers: { authorization: `Bearer ${daemon.token}` } },
			);
			expect(badQuery.status).toBe(400);
			expect(await badQuery.json()).toMatchObject({ error: "invalid_query" });
			const badStatus = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals?status=bad`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			expect(badStatus.status).toBe(400);
			expect(await badStatus.json()).toMatchObject({ error: "invalid_request" });

			const send = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-s6-http-0001",
				content: "write welcome",
			});
			expect(send.status).toBe(202);
			const created = await reader.next();
			expect(created.event).toBe("approval_created");
			const approval = created.json as { id: string; status: string; preview: string; rev: number; digest: string };
			expect(approval.status).toBe("pending");
			expect(approval.preview).toContain("+hi");

			const pending = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			const pendingBody = (await pending.json()) as {
				approvals: Array<{ id: string; status: string }>;
				pendingCount: number;
				rev: number;
			};
			expect(pendingBody.pendingCount).toBe(1);
			expect(pendingBody.approvals.map((item) => item.id)).toEqual([approval.id]);
			expect(pendingBody.rev).toBeGreaterThan(0);
			const health = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
			const healthBody = (await health.json()) as { pendingApprovals: number; activeSessions: number };
			expect(healthBody.pendingApprovals).toBe(1);
			expect(healthBody.activeSessions).toBe(1);

			const unknown = await post("/api/approvals/apr_missing/resolve", { action: "deny", digest: "x" });
			expect(unknown.status).toBe(404);
			expect(await unknown.json()).toMatchObject({ error: "approval_not_found" });
			const badOption = await post(`/api/approvals/${approval.id}/resolve`, {
				action: "approve",
				optionId: "nope",
				digest: approval.digest,
			});
			expect(badOption.status).toBe(422);
			expect(await badOption.json()).toMatchObject({ error: "unknown_option" });
			const resolved = await post(`/api/approvals/${approval.id}/resolve`, { action: "approve", digest: approval.digest });
			expect(resolved.status).toBe(200);
			const resolvedBody = (await resolved.json()) as { approval: { status: string; rev: number } };
			expect(resolvedBody.approval.status).toBe("approved");
			const resolvedEvent = await reader.next();
			expect(resolvedEvent.event).toBe("approval_resolved");
			expect(resolvedEvent.json).toMatchObject({ id: approval.id, status: "approved" });
			const second = await post(`/api/approvals/${approval.id}/resolve`, { action: "deny", digest: approval.digest });
			expect(second.status).toBe(409);
			expect(await second.json()).toMatchObject({
				error: "approval_already_resolved",
				currentStatus: "approved",
			});
			await waitFor(() => existsSync(join(repo, "welcome.txt")), 5000, 20);
			expect(readFileSync(join(repo, "welcome.txt"), "utf8")).toBe("hi");
			await waitFor(async () => {
				const list = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					headers: { authorization: `Bearer ${daemon.token}` },
				});
				const body = (await list.json()) as { sessions: Array<{ id: string; activeTurnId: string | null }> };
				return body.sessions.find((item) => item.id === session.session.id)?.activeTurnId === null;
			}, 5000, 20);
			const all = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals?status=all`, {
				headers: { authorization: `Bearer ${daemon.token}` },
			});
			const allBody = (await all.json()) as { approvals: Array<{ id: string; status: string }>; pendingCount: number };
			expect(allBody.pendingCount).toBe(0);
			expect(allBody.approvals[0]).toMatchObject({ id: approval.id, status: "approved" });
			await reader.cancel();
		} finally {
			abort.abort();
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});

	test("a large approvals snapshot with ten 60 KiB previews arrives without stream_overflow", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s6-large-snapshot-data"),
		});
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			recoveryHooks: composedRecoveryHooks(),
			prepare: createComposedPrepare(),
		});
		const abort = new AbortController();
		try {
			const now = new Date().toISOString();
			const preview = "p".repeat(60000);
			for (let index = 1; index <= 10; index += 1) {
				daemon.store.sqlite
					.query(
						`INSERT INTO approval_request (id, kind, source_type, source_id, source_turn_id, title, prompt, options_json, context_json, action_digest, inspectable, executor_generation, executor_conversation_ref, executor_task_ref, gate_key, status, resolution_action, resolution_note, resolution_grant_id, delivery_state, delivery_attempts, rev, resolved_at, created_at)
						 VALUES (?, 'factory_gate', 'factory_run', ?, NULL, 't', 'p', NULL, ?, 'd', 1, NULL, NULL, NULL, NULL, 'pending', NULL, NULL, NULL, 'none', 0, ?, NULL, ?);`,
					)
					.run(
						`apr_large_${index}`,
						`run_${index}`,
						JSON.stringify({ preview }),
						index,
						now,
					);
			}
			const response = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals/events`, {
				headers: { authorization: `Bearer ${daemon.token}` },
				signal: abort.signal,
			});
			expect(response.status).toBe(200);
			const reader = new SseReader(response.body as unknown as SseBody);
			const snapshot = await reader.next(8000);
			expect(snapshot.event).toBe("snapshot");
			expect(snapshot.json.pendingCount).toBe(10);
			const approvals = snapshot.json.approvals as Array<{ preview: string }>;
			expect(approvals).toHaveLength(10);
			expect(approvals.every((approval) => approval.preview.length === 60000)).toBe(true);
			await reader.cancel();
		} finally {
			abort.abort();
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	}, 12000);

	test("pending approvals count in health but never block a graceful stop by themselves", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s6-probe-data"),
		});
		const daemon = startDaemon({
			paths,
			port: 0,
			installSignalHandlers: false,
			migrations: composedMigrations(),
			recoveryHooks: composedRecoveryHooks(),
			prepare: createComposedPrepare(),
		});
		try {
			const now = new Date().toISOString();
			for (let index = 1; index <= 3; index += 1) {
				daemon.store.sqlite
					.query(
						`INSERT INTO approval_request (id, kind, source_type, source_id, source_turn_id, title, prompt, options_json, context_json, action_digest, inspectable, executor_generation, executor_conversation_ref, executor_task_ref, gate_key, status, resolution_action, resolution_note, resolution_grant_id, delivery_state, delivery_attempts, rev, resolved_at, created_at)
						 VALUES (?, 'factory_gate', 'factory_run', 'run_x', NULL, 't', 'p', NULL, '{}', 'd', 1, NULL, NULL, NULL, NULL, 'pending', NULL, NULL, NULL, 'none', 0, ?, NULL, ?);`,
					)
					.run(`apr_probe_${index}`, index, now);
			}
			const health = await fetch(`http://127.0.0.1:${daemon.port}/api/health`);
			const body = (await health.json()) as { pendingApprovals: number; activeSessions: number };
			expect(body.pendingApprovals).toBe(3);
			expect(body.activeSessions).toBe(0);
			const stop = await fetch(`http://127.0.0.1:${daemon.port}/api/daemon/stop`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${daemon.token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({ force: false }),
			});
			expect(stop.status).toBe(200);
		} finally {
			if (!daemon.stopping) daemon.requestStop(true);
			await daemon.whenStopped;
		}
	});
});
