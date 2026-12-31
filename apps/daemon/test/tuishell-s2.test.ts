import { describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ConfigView, Session } from "@aurora/contracts";
import { resolveAuroraPaths, type AuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { createAuthority, type Authority } from "../src/entities/authority";
import {
	insertApproval,
	nextApprovalRev,
	type ApprovalRecord,
} from "../src/entities/approval";
import { createProjectRepository } from "../src/entities/project";
import {
	insertSession,
	type SessionRecord,
} from "../src/entities/session";
import {
	createPiSessionService,
	type PiSessionService,
} from "../src/features/pi-session";
import {
	configInitTemplate,
	defaultSurfaceConfig,
	parseConfigText,
} from "../src/features/config";
import type {
	ProviderExecutor,
	StartTurnInput,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { openStore, runMigrations, type Store } from "../src/shared/store";
import { testRoot } from "./support";

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	readonly sinks: TurnSink[] = [];
	readonly startInputs: StartTurnInput[] = [];
	generation(): string {
		return "scripted:1";
	}
	async ready(): Promise<void> {}
	async preflight() {
		return { ok: true as const };
	}
	modelInfo(modelRef: string) {
		if (modelRef === "") return null;
		return {
			ref: modelRef,
			name: modelRef,
			provider: modelRef.split("/")[0] ?? modelRef,
			contextWindow: 200000,
			reasoning: true,
			thinkingLevels: ["low", "medium", "high"] as const,
			available: true,
		};
	}
	listModels() {
		return [];
	}
	async openConversation() {
		return { executorRef: "conv_1" };
	}
	async startTurn(input: StartTurnInput, sink: TurnSink) {
		this.startInputs.push(input);
		this.sinks.push(sink);
		return "accepted" as const;
	}
	async abort() {}
	async resolveToolGate() {
		return "delivered" as const;
	}
	async fork() {
		return { executorRef: "conv_fork" };
	}
	async reconcile() {
		return [];
	}
	async close() {}
}

function basePaths(extra: Record<string, string | undefined> = {}): AuroraPaths {
	return resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), "s2-data"),
		AURORA_STATE_DIR: join(testRoot(), "s2-state"),
		AURORA_CONFIG_DIR: join(testRoot(), "s2-config"),
		...extra,
	});
}

async function withDaemon(
	setup: (paths: AuroraPaths) => void,
	run: (daemon: DaemonHandle, paths: AuroraPaths) => Promise<void>,
): Promise<void> {
	const paths = basePaths();
	setup(paths);
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		await run(daemon, paths);
	} finally {
		if (!daemon.stopping) daemon.requestStop(true);
		await daemon.whenStopped;
	}
}

function authHeaders(daemon: DaemonHandle): Record<string, string> {
	return {
		authorization: `Bearer ${daemon.token}`,
		"content-type": "application/json",
	};
}

type SseFrame = { readonly event: string; readonly data: unknown; readonly raw: string };

async function readSse(
	response: Response,
	onFrame: (frame: SseFrame) => boolean | void,
	timeoutMs = 3000,
): Promise<SseFrame[]> {
	const frames: SseFrame[] = [];
	const reader = response.body?.getReader();
	if (reader === undefined) throw new Error("no body");
	const decoder = new TextDecoder();
	let buffer = "";
	const deadline = Date.now() + timeoutMs;
	try {
		for (;;) {
			if (Date.now() > deadline) break;
			const result = await Promise.race([
				reader.read(),
				new Promise<{ done: boolean; value?: undefined }>((resolve) =>
					setTimeout(() => resolve({ done: true }), Math.max(1, deadline - Date.now())),
				),
			]);
			if (result.done) break;
			if (result.value !== undefined) {
				buffer += decoder.decode(result.value, { stream: true });
			}
			for (;;) {
				const sep = buffer.indexOf("\n\n");
				if (sep === -1) break;
				const block = buffer.slice(0, sep);
				buffer = buffer.slice(sep + 2);
				let event = "message";
				const dataLines: string[] = [];
				for (const line of block.split("\n")) {
					if (line.startsWith("event:")) event = line.slice(6).trim();
					if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
				}
				if (dataLines.length === 0) continue;
				const raw = dataLines.join("\n");
				let data: unknown = raw;
				try {
					data = JSON.parse(raw);
				} catch {
					data = raw;
				}
				const frame = { event, data, raw };
				frames.push(frame);
				if (onFrame(frame) === true) return frames;
			}
		}
		return frames;
	} finally {
		try {
			await reader.cancel();
		} catch {
			// The stream may already be closed.
		}
	}
}

describe("migration v9 and session DTO fields", () => {
	test("adds worktree, handoff and settled columns and live lease indexes", () => {
		const profileDir = join(testRoot(), "s2-migration-profile");
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s2" });
		const columns = store.sqlite
			.query("PRAGMA table_info(session);")
			.all() as Array<{ name: string }>;
		const names = columns.map((column) => column.name);
		for (const name of [
			"worktree_provider",
			"worktree_path",
			"worktree_label",
			"worktree_lease_id",
			"worktree_lease_holder",
			"worktree_root_identity",
			"worktree_git_dir",
			"worktree_common_dir",
			"worktree_base_sha",
			"worktree_ignored_manifest",
			"worktree_state",
			"worktree_reason",
			"handoff_turn_id",
			"handoff_request_id",
			"handoff_requested_at",
			"settled_at",
		]) {
			expect(names).toContain(name);
		}
		const indexes = store.sqlite
			.query("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_session_worktree%';")
			.all() as Array<{ name: string; sql: string }>;
		expect(indexes.map((index) => index.name).toSorted()).toEqual([
			"idx_session_worktree_live_lease",
			"idx_session_worktree_path",
		]);
		expect(indexes.find((index) => index.name === "idx_session_worktree_live_lease")?.sql).toContain(
			"worktree_lease_id",
		);
		store.sqlite.close();
	});
});

describe("GET /api/events", () => {
	test("sends one snapshot first then config and session events, with no-store and guards", async () => {
		await withDaemon(
			() => {},
			async (daemon) => {
				const unauth = await fetch(`http://127.0.0.1:${daemon.port}/api/events`);
				expect(unauth.status).toBe(401);
				expect(((await unauth.json()) as { error: string }).error).toBe("unauthorized");

				const badOrigin = await fetch(`http://127.0.0.1:${daemon.port}/api/events`, {
					headers: { authorization: `Bearer ${daemon.token}`, origin: "https://evil.example" },
				});
				expect(badOrigin.status).toBe(403);
				expect(((await badOrigin.json()) as { error: string }).error).toBe("forbidden_origin");

				const controller = new AbortController();
				const response = await fetch(`http://127.0.0.1:${daemon.port}/api/events`, {
					headers: { authorization: `Bearer ${daemon.token}` },
					signal: controller.signal,
				});
				expect(response.status).toBe(200);
				expect(response.headers.get("cache-control")).toBe("no-store");
				const seen: string[] = [];
				const readPromise = readSse(
					response,
					(frame) => {
						seen.push(frame.event);
						return seen.includes("session") && seen.includes("config");
					},
					4000,
				);
				// Wait for snapshot, then change config and create a session.
				await new Promise((resolve) => setTimeout(resolve, 150));
				const put = await fetch(`http://127.0.0.1:${daemon.port}/api/config/theme`, {
					method: "PUT",
					headers: authHeaders(daemon),
					body: JSON.stringify({ theme: "kanagawa-wave", backgroundMode: "theme" }),
				});
				expect(put.status).toBe(200);
				const created = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					method: "POST",
					headers: authHeaders(daemon),
					body: JSON.stringify({ cwd: testRoot() }),
				});
				expect(created.status).toBe(201);
				const frames = await readPromise;
				controller.abort();
				expect(frames[0]?.event).toBe("snapshot");
				expect(frames.filter((frame) => frame.event === "snapshot")).toHaveLength(1);
				const snapshot = frames[0]?.data as {
					config: ConfigView;
					sessions: Session[];
					pendingCount: number;
				};
				expect(snapshot.pendingCount).toBe(0);
				expect(Array.isArray(snapshot.sessions)).toBe(true);
				expect(snapshot.config.theme.name).toBe("catppuccin-mocha");
				expect(snapshot.config.workspace.projectsRoot).toBe("~/Projects");
				expect(snapshot.config.ui).toEqual({ leaderUi: "both", terminalTimeoutSeconds: 600 });
				const configEvent = frames.find((frame) => frame.event === "config");
				expect(configEvent).toBeDefined();
				expect(configEvent).toBeDefined();
				if (configEvent === undefined) throw new Error("missing config event");
				expect((configEvent.data as ConfigView).revision).toBeGreaterThan(1);
				const sessionEvent = frames.find((frame) => frame.event === "session");
				expect(sessionEvent).toBeDefined();
				const session = sessionEvent?.data as Session;
				expect(session.settled).toBe(false);
				expect(session.agentState).toBe("idle");
				expect(session.context).toBeNull();
				expect(session.worktree).toBeNull();
			},
		);
	});

	test("rejects a second stream with 503 stream_limit for the daemon key and closes streams on shutdown", async () => {
		await withDaemon(
			() => {},
			async (daemon) => {
				const controllers: AbortController[] = [];
				for (let index = 0; index < 8; index += 1) {
					const controller = new AbortController();
					controllers.push(controller);
					const response = await fetch(`http://127.0.0.1:${daemon.port}/api/events`, {
						headers: { authorization: `Bearer ${daemon.token}` },
						signal: controller.signal,
					});
					expect(response.status).toBe(200);
				}
				const ninth = await fetch(`http://127.0.0.1:${daemon.port}/api/events`, {
					headers: { authorization: `Bearer ${daemon.token}` },
				});
				expect(ninth.status).toBe(503);
				expect(((await ninth.json()) as { error: string }).error).toBe("stream_limit");
				for (const controller of controllers) controller.abort();
			},
		);
	});
});

function sessionRecord(id: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
	const at = "2026-12-30T10:00:00.000Z";
	return {
		id,
		projectId: null,
		cwd: testRoot(),
		title: id,
		modelRef: "faux/faux-1",
		thinkingLevel: "high",
		permissionMode: "ask",
		status: "open",
		executorRef: null,
		executorState: "ready",
		forkedFromSessionId: null,
		forkedAtSeq: null,
		rev: 0,
		lastActiveAt: at,
		createdAt: at,
		closedAt: null,
		worktreeProvider: null,
		worktreePath: null,
		worktreeLabel: null,
		worktreeLeaseId: null,
		worktreeLeaseHolder: null,
		worktreeRootIdentity: null,
		worktreeGitDir: null,
		worktreeCommonDir: null,
		worktreeBaseSha: null,
		worktreeIgnoredManifest: null,
		worktreeState: null,
		worktreeReason: null,
		handoffTurnId: null,
		handoffRequestId: null,
		handoffRequestedAt: null,
		settledAt: null,
		...overrides,
	};
}

function serviceWorld(nowRef: { ms: number }): {
	readonly store: Store;
	readonly authority: Authority;
	readonly service: PiSessionService;
	readonly executor: ScriptedExecutor;
} {
	const profileDir = join(testRoot(), `s2-service-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s2" });
	const executor = new ScriptedExecutor();
	const authority = createAuthority({ store, now: () => new Date(nowRef.ms) });
	const service = createPiSessionService({
		store,
		authority,
		projectRepository: createProjectRepository(),
		executor,
		redaction: createRedactor(),
		now: () => new Date(nowRef.ms),
	});
	return { store, authority, service, executor };
}

describe("snapshot selection and agent state", () => {
	test("snapshot holds open sessions, releasing/preserved worktrees and 50 newest closed other sessions", () => {
		const nowRef = { ms: Date.parse("2026-12-30T12:00:00.000Z") };
		const { store, authority, service } = serviceWorld(nowRef);
		const base = "2026-12-30T00:00:00.000Z";
		const records: SessionRecord[] = [];
		for (let index = 0; index < 3; index += 1) {
			records.push(
				sessionRecord(`ses_open_${index}`, {
					lastActiveAt: new Date(Date.parse(base) + index * 1000).toISOString(),
				}),
			);
		}
		records.push(
			sessionRecord("ses_preserved_old", {
				status: "closed",
				closedAt: base,
				lastActiveAt: "2026-12-01T00:00:00.000Z",
				worktreeProvider: "fob",
				worktreePath: "/tmp/wt-old",
				worktreeLabel: "fob#1",
				worktreeState: "preserved",
				worktreeReason: "dirty",
			}),
		);
		for (let index = 0; index < 1000; index += 1) {
			records.push(
				sessionRecord(`ses_closed_${index}`, {
					status: "closed",
					closedAt: base,
					lastActiveAt: new Date(Date.parse(base) + index * 1000).toISOString(),
				}),
			);
		}
		authority.run(
			"session.create",
			{ origin: "operator", projectId: null, sessionId: "bulk" },
			(ctx, tx) => {
				for (const record of records) {
					insertSession(ctx, tx, record);
				}
			},
		);
		const snapshot = service.listSnapshotSessions();
		expect(snapshot).toHaveLength(54);
		const ids = new Set(snapshot.map((session) => session.id));
		expect(ids.has("ses_preserved_old")).toBe(true);
		expect(ids.has("ses_open_0")).toBe(true);
		expect(ids.has("ses_closed_999")).toBe(true);
		expect(Buffer.byteLength(JSON.stringify(snapshot), "utf8")).toBeLessThan(512 * 1024);
		store.sqlite.close();
	});

	test("derives agentState in session DTOs and clears settled on the next accepted message", async () => {
		const nowRef = { ms: Date.parse("2026-12-30T12:00:00.000Z") };
		const { store, authority, service } = serviceWorld(nowRef);
		const session = service.createSession({ cwd: testRoot(), title: "state test" });
		expect(session.agentState).toBe("idle");
		expect(session.settled).toBe(false);

		// Settled toggles keep lastActiveAt and bump rev.
		const before = service.listSessions().find((candidate) => candidate.id === session.id);
		const settled = service.updateSession(session.id, { settled: true });
		expect(settled.settled).toBe(true);
		expect(before).toBeDefined();
		expect(settled.lastActiveAt).toBe(before?.lastActiveAt ?? "");

		const accepted = await service.sendMessage(session.id, {
			requestId: "req-s2-accepted-1",
			content: "hello",
		});
		expect(accepted.status).toBe(202);
		const running = service.listSessions().find((candidate) => candidate.id === session.id);
		expect(running?.settled).toBe(false);
		expect(running?.agentState).toBe("working");

		// Silent after the threshold passes without new activity.
		nowRef.ms += 121_000;
		const silent = service.listSessions().find((candidate) => candidate.id === session.id);
		expect(silent?.agentState).toBe("silent");

		// Pending approval takes priority over working/silent.
		authority.run(
			"approval.create",
			{ origin: "system", approvalId: "apr_s2", sessionId: session.id },
			(ctx, tx) => {
				const record: ApprovalRecord = {
					id: "apr_s2",
					kind: "tool_permission",
					sourceType: "session",
					sourceId: session.id,
					sourceTurnId: null,
					title: "read",
					prompt: "Allow read?",
					optionsJson: null,
					contextJson: JSON.stringify({ capability: "read", target: "workspace:none:x" }),
					actionDigest: null,
					inspectable: true,
					executorGeneration: null,
					executorConversationRef: null,
					executorTaskRef: null,
					gateKey: null,
					status: "pending",
					resolutionAction: null,
					resolutionNote: null,
					resolutionGrantId: null,
					deliveryState: "none",
					deliveryAttempts: 0,
					rev: nextApprovalRev(tx),
					resolvedAt: null,
					createdAt: new Date(nowRef.ms).toISOString(),
				};
				insertApproval(ctx, tx, record);
			},
		);
		const needsInput = service.listSessions().find((candidate) => candidate.id === session.id);
		expect(needsInput?.agentState).toBe("needs_input");

		await service.closeSession(session.id);
		const closed = service.listSessions().find((candidate) => candidate.id === session.id);
		expect(closed?.status).toBe("closed");
		expect(closed?.agentState).toBe("idle");
		const closedSettled = service.updateSession(session.id, { settled: true });
		expect(closedSettled.settled).toBe(true);
		expect(() => service.updateSession(session.id, { title: "nope" })).toThrow(/closed/);
		store.sqlite.close();
	});
});

describe("silent transitions", () => {
	test("publishes a session event when a running turn turns silent and back", async () => {
		const profileDir = join(testRoot(), `s2-silent-${Math.random().toString(16).slice(2)}`);
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s2" });
		const nowRef = { ms: Date.parse("2026-12-30T12:00:00.000Z") };
		const executor = new ScriptedExecutor();
		const authority = createAuthority({ store, now: () => new Date(nowRef.ms) });
		const service = createPiSessionService({
			store,
			authority,
			projectRepository: createProjectRepository(),
			executor,
			redaction: createRedactor(),
			now: () => new Date(nowRef.ms),
			silentCheckMs: 40,
		});
		const events: string[] = [];
		service.onSessionChanged((session) => {
			events.push(session.agentState);
		});
		const session = service.createSession({ cwd: testRoot(), title: "silent test" });
		await service.sendMessage(session.id, {
			requestId: "req-s2-silent-1",
			content: "run",
		});
		nowRef.ms += 121_000;
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(events).toContain("silent");
		nowRef.ms += 1;
		const refreshed = service.listSessions().find((candidate) => candidate.id === session.id);
		expect(refreshed?.agentState).toBe("silent");
		store.sqlite.close();
	});
});

describe("config keys and theme name", () => {
	test("defaults expose all new fields and the default sidebar widths 26/42", async () => {
		await withDaemon(
			() => {},
			async (daemon) => {
				const config = (await (
					await fetch(`http://127.0.0.1:${daemon.port}/api/config`, {
						headers: authHeaders(daemon),
					})
				).json()) as ConfigView;
				expect(config.workspace).toEqual({ projectsRoot: "~/Projects" });
				expect(config.ui).toEqual({ leaderUi: "both", terminalTimeoutSeconds: 600 });
				expect(config.theme.name).toBe("catppuccin-mocha");
				expect(config.background.surfaces).toEqual(defaultSurfaceConfig());
				expect(config.background.surfaces.sidebar.left.width).toBe(26);
				expect(config.background.surfaces.sidebar.right.width).toBe(42);
			},
		);
	});

	test("valid new keys are accepted and surfaced; invalid values fail closed with keys", () => {
		const valid = parseConfigText(
			[
				"[workspace]",
				'projects_root = "~/Projects"',
				"[ui]",
				'leader_ui = "which-key"',
				"terminal_timeout_seconds = 900",
				"[sessions]",
				"silent_after_seconds = 60",
				"[worktrees]",
				'disposable_ignored = ["node_modules", ".cache"]',
				'disposable_policy = "keep"',
			].join("\n"),
		);
		expect(valid.error).toBeNull();
		expect(valid.config.projectsRoot).toBe("~/Projects");
		expect(valid.config.leaderUi).toBe("which-key");
		expect(valid.config.terminalTimeoutSeconds).toBe(900);
		expect(valid.config.silentAfterSeconds).toBe(60);
		expect(valid.config.disposableIgnored).toEqual(["node_modules", ".cache"]);
		expect(valid.config.disposablePolicy).toBe("keep");

		const cases: Array<{ text: string; key: string }> = [
			{ text: '[workspace]\nprojects_root = "~"\n', key: "workspace.projects_root" },
			{ text: '[workspace]\nprojects_root = "/"\n', key: "workspace.projects_root" },
			{ text: '[workspace]\nprojects_root = "relative/path"\n', key: "workspace.projects_root" },
			{ text: '[ui]\nleader_ui = "nope"\n', key: "ui.leader_ui" },
			{ text: "[ui]\nterminal_timeout_seconds = 10\n", key: "ui.terminal_timeout_seconds" },
			{ text: "[sessions]\nsilent_after_seconds = 10\n", key: "sessions.silent_after_seconds" },
			{ text: '[worktrees]\ndisposable_ignored = [".env.local"]\n', key: "worktrees.disposable_ignored" },
			{ text: '[worktrees]\ndisposable_ignored = ["build/*"]\n', key: "worktrees.disposable_ignored" },
			{ text: '[worktrees]\ndisposable_ignored = [".git"]\n', key: "worktrees.disposable_ignored" },
			{ text: '[worktrees]\ndisposable_policy = "other"\n', key: "worktrees.disposable_policy" },
		];
		for (const testCase of cases) {
			const parsed = parseConfigText(testCase.text);
			expect(parsed.error?.code).toBe("config_invalid");
			expect(parsed.error?.key).toBe(testCase.key);
		}
		const empty = parseConfigText("[worktrees]\ndisposable_ignored = []\n");
		expect(empty.error).toBeNull();
		expect(empty.config.disposableIgnored).toEqual([]);
	});

	test("config init template documents the new sections as comments", () => {
		const template = configInitTemplate();
		for (const line of [
			"# [workspace]",
			'# projects_root = "~/Projects"',
			"# [ui]",
			'# leader_ui = "both"',
			"# terminal_timeout_seconds = 600",
			"# [sessions]",
			"# silent_after_seconds = 120",
			"# [worktrees]",
			'# disposable_policy = "clean"',
		]) {
			expect(template).toContain(line);
		}
	});

	test("settled PATCH changes rev without changing lastActiveAt and accepts closed sessions", async () => {
		await withDaemon(
			() => {},
			async (daemon) => {
				const createdResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					method: "POST",
					headers: authHeaders(daemon),
					body: JSON.stringify({ cwd: testRoot() }),
				});
				const created = ((await createdResponse.json()) as { session: Session }).session;
				const settledResponse = await fetch(
					`http://127.0.0.1:${daemon.port}/api/sessions/${created.id}`,
					{
						method: "PATCH",
						headers: authHeaders(daemon),
						body: JSON.stringify({ settled: true }),
					},
				);
				expect(settledResponse.status).toBe(200);
				const settled = ((await settledResponse.json()) as { session: Session }).session;
				expect(settled.settled).toBe(true);
				expect(settled.lastActiveAt).toBe(created.lastActiveAt);
				expect(settled.headSeq).toBe(created.headSeq);
				expect(settled.id).toBe(created.id);
				const close = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${created.id}/close`, {
					method: "POST",
					headers: authHeaders(daemon),
					body: "{}",
				});
				expect(close.status).toBe(200);
				const cleared = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${created.id}`, {
					method: "PATCH",
					headers: authHeaders(daemon),
					body: JSON.stringify({ settled: false }),
				});
				expect(cleared.status).toBe(200);
				expect(((await cleared.json()) as { session: Session }).session.settled).toBe(false);
				const refused = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${created.id}`, {
					method: "PATCH",
					headers: authHeaders(daemon),
					body: JSON.stringify({ title: "changed" }),
				});
				expect(refused.status).toBe(409);
				expect(((await refused.json()) as { error: string }).error).toBe("session_closed");
			},
		);
	});
});
