import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { createComposedPrepare, composedMigrations, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createAuthority } from "../src/entities/authority";
import { createProjectRepository } from "../src/entities/project";
import { findSessionById, listAllEntries, listTurns } from "../src/entities/session";
import { createGrantAuthority } from "../src/features/grant-authority";
import { createPiSessionService, type PiSessionService } from "../src/features/pi-session";
import { createRegisterProject } from "../src/features/register-project";
import type {
	ProviderExecutor,
	StartTurnInput,
	ToolGateDecision,
	ToolGateDelivery,
	ToolGateReference,
	TurnSink,
} from "../src/shared/provider-executor";
import { createRedactor } from "../src/shared/redaction";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, readStoreVersion, runMigrations, unitOfWork } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function makeRepo(): string {
	const path = join(testRoot(), `s5-repo-${Date.now()}-${Math.random().toString(16).slice(2)}`);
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

class ScriptedExecutor implements ProviderExecutor {
	readonly kind = "scripted" as const;
	readonly capabilities = { toolGate: true, steer: true, fork: true };
	readonly startInputs: StartTurnInput[] = [];
	readonly sinks: TurnSink[] = [];
	readonly aborted: string[] = [];
	generation(): string {
		return "scripted:1";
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
	async ready(): Promise<void> {}
	async preflight(): Promise<Awaited<ReturnType<ProviderExecutor["preflight"]>>> {
		return { ok: true };
	}
	async openConversation(): Promise<{ executorRef: string }> {
		return { executorRef: "conv_s5" };
	}
	async startTurn(input: StartTurnInput, sink: TurnSink): Promise<"accepted" | "idle"> {
		this.startInputs.push(input);
		this.sinks.push(sink);
		return "accepted";
	}
	async abort(executorRef: string): Promise<void> {
		this.aborted.push(executorRef);
	}
	async resolveToolGate(
		_gate: ToolGateReference,
		_decision: ToolGateDecision,
	): Promise<ToolGateDelivery> {
		return "delivered";
	}
	async fork(): Promise<{ executorRef: string }> {
		return { executorRef: "conv_s5_fork" };
	}
	async reconcile() {
		return [];
	}
	async close(): Promise<void> {}
}

async function withDaemon(run: (daemon: ReturnType<typeof startDaemon>) => Promise<void>): Promise<void> {
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), `s5-data-${Math.random().toString(16).slice(2)}`),
	});
	const executor = new ScriptedExecutor();
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		recoveryHooks: composedRecoveryHooks(),
		prepare: createComposedPrepare({ executor }),
	});
	try {
		await run(daemon);
	} finally {
		daemon.requestStop(true);
		await daemon.whenStopped;
	}
}

function authHeaders(daemon: ReturnType<typeof startDaemon>, json = true): Record<string, string> {
	return {
		authorization: `Bearer ${daemon.token}`,
		...(json ? { "content-type": "application/json" } : {}),
	};
}

describe("S5 migration v7", () => {
	test("revokes and audits live orphan session grants and preserves dead rows and history", () => {
		const profileDir = join(testRoot(), "s5-v7-profile");
		mkdirSync(profileDir, { recursive: true });
		const path = join(profileDir, "aurora.sqlite");
		const all = composedMigrations().filter((migration) => migration.version <= 7);
		const v6 = all.filter((migration) => migration.version <= 6);
		const store = openStore(path, 6);
		runMigrations({
			store,
			migrations: v6,
			profileDir,
			instanceId: "v6",
			now: () => new Date("2026-12-29T12:00:00.000Z"),
		});
		const project = "prj_v7";
		store.sqlite
			.query(
				"INSERT INTO project (id, name, root_path, root_identity, default_branch, approval_policy, status, created_at) VALUES (?, 'p', '/tmp/p', 'root', 'main', 'ask', 'active', '2026-12-29T00:00:00.000Z');",
			)
			.run(project);
		store.sqlite
			.query(
				"INSERT INTO session (id, project_id, cwd, title, model_ref, thinking_level, permission_mode, status, executor_ref, executor_state, forked_from_session_id, forked_at_seq, rev, last_active_at, created_at, closed_at) VALUES ('ses_real', ?, '/tmp', '', 'faux/faux-1', 'high', 'ask', 'open', NULL, 'ready', NULL, NULL, 0, '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z', NULL);",
			)
			.run(project);
		const insertGrant = store.sqlite.query(
			`INSERT INTO auth_grant (id, scope, capability, project_id, session_id, spent_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-29T00:00:00.000Z');`,
		);
		insertGrant.run("grt_live_orphan", "once", "edit", project, "ses_ghost", null, null);
		insertGrant.run("grt_spent_orphan", "once", "edit", project, "ses_ghost", "2026-12-29T01:00:00.000Z", null);
		insertGrant.run("grt_real", "session", "read", project, "ses_real", null, null);
		insertGrant.run("grt_always", "always", "read", project, null, null, null);
		store.sqlite
			.query(
				"INSERT INTO grant_request (request_id, request_hash, grant_id, created_at) VALUES ('req-orphan-1', 'hash', 'grt_live_orphan', '2026-12-29T00:00:00.000Z');",
			)
			.run();
		const outcome = runMigrations({
			store,
			migrations: all,
			profileDir,
			instanceId: "v7",
			now: () => new Date("2026-12-30T12:00:00.000Z"),
		});
		expect(outcome.fromVersion).toBe(6);
		expect(outcome.toVersion).toBe(7);
		expect(readStoreVersion(path)).toBe(7);
		expect(readdirSync(join(profileDir, "backups"))).toContain(
			"aurora-2026-12-30T12-00-00-000Z-v6.sqlite",
		);
		const rows = store.sqlite
			.query("SELECT id, session_id, orphan_session_ref, provenance, spent_at, revoked_at FROM auth_grant ORDER BY id;")
			.all() as Array<{
			id: string;
			session_id: string | null;
			orphan_session_ref: string | null;
			provenance: string;
			spent_at: string | null;
			revoked_at: string | null;
		}>;
		const live = rows.find((row) => row.id === "grt_live_orphan");
		const spent = rows.find((row) => row.id === "grt_spent_orphan");
		const real = rows.find((row) => row.id === "grt_real");
		const always = rows.find((row) => row.id === "grt_always");
		expect(live).toMatchObject({
			session_id: null,
			orphan_session_ref: "ses_ghost",
			provenance: "manual",
		});
		expect(live?.revoked_at).toEqual(expect.any(String));
		expect(spent).toMatchObject({
			session_id: null,
			orphan_session_ref: "ses_ghost",
			provenance: "manual",
			revoked_at: null,
		});
		expect(spent?.spent_at).toEqual(expect.any(String));
		expect(real?.session_id).toBe("ses_real");
		expect(always?.orphan_session_ref).toBeNull();
		expect(always?.revoked_at).toBeNull();
		const audits = store.sqlite
			.query("SELECT action, origin, target, grant_id, outcome, reason, created_at, settled_at FROM effect_audit;")
			.all() as Array<Record<string, unknown>>;
		expect(audits.length).toBe(1);
		expect(audits[0]).toMatchObject({
			action: "grant.revoke.system",
			origin: "system",
			target: "grant:grt_live_orphan",
			grant_id: "grt_live_orphan",
			outcome: "completed",
			reason: "orphan_session",
		});
		expect(audits[0]?.created_at).toEqual(expect.any(String));
		expect(audits[0]?.settled_at).toEqual(expect.any(String));
		const request = store.sqlite
			.query("SELECT grant_id FROM grant_request WHERE request_id = 'req-orphan-1';")
			.get() as { grant_id: string };
		expect(request.grant_id).toBe("grt_live_orphan");
		store.sqlite.close();
	});

	test("a failing foreign_keys off migration rolls back and keeps foreign_keys on", () => {
		const profileDir = join(testRoot(), "s5-fk-fail");
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), 2);
		const base = [
			{
				version: 1,
				name: "parent",
				statements: ["CREATE TABLE parent (id TEXT PRIMARY KEY);"],
			},
		];
		runMigrations({ store, migrations: base, profileDir, instanceId: "base" });
		const failing = [
			...base,
			{
				version: 2,
				name: "bad_fk",
				foreignKeys: "off" as const,
				statements: [
					"CREATE TABLE child (pid TEXT REFERENCES parent(id));",
					"INSERT INTO child VALUES ('missing');",
				],
			},
		];
		expect(() =>
			runMigrations({ store, migrations: failing, profileDir, instanceId: "fail" }),
		).toThrow("migration_failed");
		expect(readStoreVersion(join(profileDir, "aurora.sqlite"))).toBe(1);
		const fk = store.sqlite.query("PRAGMA foreign_keys;").get() as { foreign_keys: number };
		expect(fk.foreign_keys).toBe(1);
		const tables = store.sqlite
			.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'child';")
			.all();
		expect(tables).toEqual([]);
		expect(readdirSync(join(profileDir, "backups")).some((name) => name.endsWith("-v1.sqlite"))).toBe(true);
		store.sqlite.close();
	});
});

describe("S5 session grants over HTTP and close", () => {
	test("session-scoped grants validate the live session, replay first, and end on close", async () => {
		await withDaemon(async (daemon) => {
			const repo = makeRepo();
			const projectResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
				method: "POST",
				headers: authHeaders(daemon),
				body: JSON.stringify({ name: "s5-project", rootPath: repo }),
			});
			const project = (await projectResponse.json()) as { project: { id: string } };
			const otherProjectResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
				method: "POST",
				headers: authHeaders(daemon),
				body: JSON.stringify({ name: "s5-other", rootPath: makeRepo() }),
			});
			const otherProject = (await otherProjectResponse.json()) as { project: { id: string } };
			const sessionResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
				method: "POST",
				headers: authHeaders(daemon),
				body: JSON.stringify({ projectId: project.project.id }),
			});
			const session = (await sessionResponse.json()) as { session: { id: string } };
			const postGrant = (body: Record<string, unknown>) =>
				fetch(`http://127.0.0.1:${daemon.port}/api/grants`, {
					method: "POST",
					headers: authHeaders(daemon),
					body: JSON.stringify(body),
				});
			const missingSession = await postGrant({
				requestId: "req-s5-missing-01",
				scope: "session",
				capability: "read",
				projectId: project.project.id,
				sessionId: "ses_missing",
			});
			expect(missingSession.status).toBe(404);
			expect(await missingSession.json()).toMatchObject({ error: "session_not_found" });
			const noSession = await postGrant({
				requestId: "req-s5-nosess-001",
				scope: "session",
				capability: "read",
				projectId: project.project.id,
			});
			expect(noSession.status).toBe(422);
			expect(await noSession.json()).toMatchObject({ error: "session_id_required" });
			const mismatch = await postGrant({
				requestId: "req-s5-mismatch-1",
				scope: "session",
				capability: "read",
				projectId: otherProject.project.id,
				sessionId: session.session.id,
			});
			expect(mismatch.status).toBe(422);
			expect(await mismatch.json()).toMatchObject({ error: "session_project_mismatch" });
			const created = await postGrant({
				requestId: "req-s5-session-01",
				scope: "session",
				capability: "read",
				projectId: project.project.id,
				sessionId: session.session.id,
			});
			expect(created.status).toBe(201);
			const body = (await created.json()) as {
				grant: { id: string; scope: string; sessionId: string; provenance: string; revokedAt: string | null };
			};
			expect(body.grant).toMatchObject({
				scope: "session",
				sessionId: session.session.id,
				provenance: "manual",
				revokedAt: null,
			});

			const close = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/close`,
				{ method: "POST", headers: authHeaders(daemon, false) },
			);
			expect(close.status).toBe(200);
			const closed = (await close.json()) as {
				session: { status: string; closedAt: string | null; id: string };
			};
			expect(closed.session.status).toBe("closed");
			expect(closed.session.closedAt).toEqual(expect.any(String));
			const revoked = daemon.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(body.grant.id) as { revoked_at: string | null };
			expect(revoked.revoked_at).toEqual(expect.any(String));
			const revokeAudits = daemon.store.sqlite
				.query("SELECT action, target FROM effect_audit WHERE action = 'grant.revoke.system';")
				.all() as Array<{ action: string; target: string }>;
			expect(revokeAudits.some((row) => row.target === `grant:${body.grant.id}`)).toBe(true);

			// Replay returns the original grant before session validation.
			const replay = await postGrant({
				requestId: "req-s5-session-01",
				scope: "session",
				capability: "read",
				projectId: project.project.id,
				sessionId: session.session.id,
			});
			expect(replay.status).toBe(201);
			const replayBody = (await replay.json()) as { grant: { id: string; revokedAt: string | null } };
			expect(replayBody.grant.id).toBe(body.grant.id);
			expect(replayBody.grant.revokedAt).not.toBeNull();
			// New grants for a closed session are refused.
			const afterClose = await postGrant({
				requestId: "req-s5-afterclose",
				scope: "session",
				capability: "read",
				projectId: project.project.id,
				sessionId: session.session.id,
			});
			expect(afterClose.status).toBe(409);
			expect(await afterClose.json()).toMatchObject({ error: "session_closed" });

			// Closing again is idempotent and writes nothing.
			const beforeEntries = (daemon.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count;
			const beforeAudits = (daemon.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit;").get() as { count: number }).count;
			const closeAgain = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/close`,
				{ method: "POST", headers: authHeaders(daemon, false) },
			);
			expect(closeAgain.status).toBe(200);
			expect(
				(daemon.store.sqlite.query("SELECT COUNT(*) AS count FROM session_entry;").get() as { count: number }).count,
			).toBe(beforeEntries);
			expect(
				(daemon.store.sqlite.query("SELECT COUNT(*) AS count FROM effect_audit;").get() as { count: number }).count,
			).toBe(beforeAudits);
			// Later messages and patches are refused, list and fork keep working.
			const message = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/messages`,
				{
					method: "POST",
					headers: authHeaders(daemon),
					body: JSON.stringify({ requestId: "req-closed-mail1", content: "hi" }),
				},
			);
			expect(message.status).toBe(409);
			expect(await message.json()).toMatchObject({ error: "session_closed" });
			const patch = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}`,
				{
					method: "PATCH",
					headers: authHeaders(daemon),
					body: JSON.stringify({ title: "no" }),
				},
			);
			expect(patch.status).toBe(409);
			const list = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
				headers: authHeaders(daemon, false),
			});
			expect(((await list.json()) as { sessions: Array<{ id: string; status: string }> }).sessions).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: session.session.id, status: "closed" })]),
			);
			const fork = await fetch(
				`http://127.0.0.1:${daemon.port}/api/sessions/${session.session.id}/fork`,
				{ method: "POST", headers: authHeaders(daemon), body: JSON.stringify({ atSeq: 0 }) },
			);
			expect(fork.status).toBe(201);
			expect(((await fork.json()) as { session: { permissionMode: string } }).session.permissionMode).toBe("ask");
		});
	});
});

describe("S5 close linearization", () => {
	test("closing interrupts running and queued turns, revokes session grants and aborts the executor", async () => {
		const profileDir = join(testRoot(), `s5-close-profile-${Date.now()}`);
		mkdirSync(profileDir, { recursive: true });
		const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
		runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s5" });
		const authority = createAuthority({ store });
		const projectRepository = createProjectRepository();
		const repo = makeRepo();
		const projectService = createRegisterProject({ store, authority });
		const project = projectService.register({ name: "close-project", rootPath: repo });
		const grantService = createGrantAuthority({ store, projectRepository, authority });
		const executor = new ScriptedExecutor();
		const service: PiSessionService = createPiSessionService({
			store,
			authority,
			projectRepository,
			executor,
			redaction: createRedactor(),
		});
		try {
			const session = service.createSession({ projectId: project.id, modelRef: "faux/faux-1" });
			const grant = grantService.create({
				requestId: "req-close-grant01",
				scope: "session",
				capability: "read",
				projectId: project.id,
				sessionId: session.id,
			});
			const first = await service.sendMessage(session.id, {
				requestId: "req-close-run001",
				content: "first",
			});
			await waitFor(() => executor.sinks.length === 1);
			executor.sinks[0]?.fragment(first.receipt.turnId, "partial");
			const queued = await service.sendMessage(session.id, {
				requestId: "req-close-queue1",
				content: "second",
			});
			const closed = await service.closeSession(session.id);
			expect(closed.status).toBe("closed");
			expect(closed.closedAt).not.toBeNull();
			expect(executor.aborted).toContain("conv_s5");
			const turns = unitOfWork(store, (tx) => listTurns(tx, session.id));
			expect(turns.find((turn) => turn.id === first.receipt.turnId)).toMatchObject({
				status: "interrupted",
				errorReason: "session_closed",
			});
			expect(turns.find((turn) => turn.id === queued.receipt.turnId)).toMatchObject({
				status: "interrupted",
				errorReason: "session_closed",
			});
			const entries = unitOfWork(store, (tx) => listAllEntries(tx, session.id));
			expect(entries.some((entry) => entry.kind === "interrupt" && entry.partial)).toBe(true);
			expect(entries.filter((entry) => entry.kind === "notice").length).toBeGreaterThanOrEqual(2);
			const grantRow = store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(grant.id) as { revoked_at: string | null };
			expect(grantRow.revoked_at).toEqual(expect.any(String));
			expect(unitOfWork(store, (tx) => findSessionById(tx, session.id))?.status).toBe("closed");
		} finally {
			store.sqlite.close();
		}
	});
});
