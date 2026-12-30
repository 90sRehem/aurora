import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { composedMigrations, composedPrepare } from "../src/app/compose";
import { startDaemon, type DaemonHandle } from "../src/app/daemon-lifecycle";
import { sanitizedGitEnv } from "../src/shared/git";
import { testRoot } from "./support";

let repoCounter = 0;

function runGit(args: readonly string[], cwd?: string): void {
	const result = spawnSync("git", [...args], {
		cwd,
		env: sanitizedGitEnv(process.env),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	}
}

function makeRepo(): string {
	const path = join(testRoot(), `grant-repo-${(repoCounter += 1)}`);
	mkdirSync(path, { recursive: true });
	runGit(["init", "-q"], path);
	runGit(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"commit",
			"--allow-empty",
			"-q",
			"-m",
			"init",
		],
		path,
	);
	return realpathSync(path);
}

async function withDaemon(run: (daemon: DaemonHandle) => Promise<void>): Promise<void> {
	const paths = resolveAuroraPaths({
		...process.env,
		AURORA_DATA_DIR: join(testRoot(), "grant-data"),
	});
	const daemon = startDaemon({
		paths,
		port: 0,
		installSignalHandlers: false,
		migrations: composedMigrations(),
		prepare: composedPrepare,
	});
	try {
		await run(daemon);
	} finally {
		if (!daemon.stopping) {
			daemon.requestStop(true);
		}
		await daemon.whenStopped;
	}
}

function authHeaders(daemon: DaemonHandle): Record<string, string> {
	return {
		authorization: `Bearer ${daemon.token}`,
		"content-type": "application/json",
	};
}

async function createProject(daemon: DaemonHandle, name: string): Promise<string> {
	const response = await fetch(`http://127.0.0.1:${daemon.port}/api/projects`, {
		method: "POST",
		headers: authHeaders(daemon),
		body: JSON.stringify({ name, rootPath: makeRepo() }),
	});
	expect(response.status).toBe(201);
	const body = (await response.json()) as { project: { id: string } };
	return body.project.id;
}

async function postGrant(
	daemon: DaemonHandle,
	body: Record<string, unknown>,
): Promise<Response> {
	return fetch(`http://127.0.0.1:${daemon.port}/api/grants`, {
		method: "POST",
		headers: authHeaders(daemon),
		body: JSON.stringify(body),
	});
}

async function deleteGrant(daemon: DaemonHandle, id: string): Promise<Response> {
	return fetch(`http://127.0.0.1:${daemon.port}/api/grants/${encodeURIComponent(id)}`, {
		method: "DELETE",
		headers: { authorization: `Bearer ${daemon.token}` },
	});
}

type GrantBody = {
	grant: {
		id: string;
		scope: string;
		capability: string;
		projectId: string | null;
		sessionId: string | null;
		spentAt: string | null;
		revokedAt: string | null;
		createdAt: string;
	};
};

function counts(daemon: DaemonHandle): {
	grants: number;
	requests: number;
	audits: Record<string, number>;
} {
	const grants = daemon.store.sqlite
		.query("SELECT count(*) AS count FROM auth_grant;")
		.get() as { count: number };
	const requests = daemon.store.sqlite
		.query("SELECT count(*) AS count FROM grant_request;")
		.get() as { count: number };
	const auditRows = daemon.store.sqlite
		.query("SELECT action, count(*) AS count FROM effect_audit GROUP BY action;")
		.all() as Array<{ action: string; count: number }>;
	const audits: Record<string, number> = {};
	for (const row of auditRows) {
		audits[row.action] = row.count;
	}
	return { grants: grants.count, requests: requests.count, audits };
}

describe("POST /api/grants", () => {
	test("creates a grant with a completed audit row and idempotent requestId replay", async () => {
		await withDaemon(async (daemon) => {
			const projectId = await createProject(daemon, "grant-project");
			const body = {
				requestId: "request-alpha-0001",
				scope: "once",
				capability: "edit",
				projectId,
			};
			const first = await postGrant(daemon, body);
			expect(first.status).toBe(201);
			const created = (await first.json()) as GrantBody;
			expect(created.grant.id.startsWith("grt_")).toBe(true);
			expect(created.grant).toMatchObject({
				scope: "once",
				capability: "edit",
				projectId,
				sessionId: null,
				spentAt: null,
				revokedAt: null,
			});
			expect(created.grant.createdAt).toMatch(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
			);

			const audit = daemon.store.sqlite
				.query("SELECT * FROM effect_audit WHERE action = 'grant.create';")
				.all() as Array<Record<string, unknown>>;
			expect(audit.length).toBe(1);
			expect(audit[0]).toMatchObject({
				origin: "operator",
				outcome: "completed",
				grant_id: null,
				target: `project:${projectId}`,
			});
			const mapping = daemon.store.sqlite
				.query("SELECT * FROM grant_request WHERE request_id = ?;")
				.get(body.requestId) as { request_id: string; grant_id: string; request_hash: string };
			expect(mapping.grant_id).toBe(created.grant.id);
			expect(mapping.request_hash.length).toBeGreaterThan(0);

			const beforeReplay = counts(daemon);
			const replay = await postGrant(daemon, body);
			expect(replay.status).toBe(201);
			expect(((await replay.json()) as GrantBody).grant.id).toBe(created.grant.id);
			expect(counts(daemon)).toEqual(beforeReplay);

			const conflict = await postGrant(daemon, { ...body, capability: "shell" });
			expect(conflict.status).toBe(409);
			expect(((await conflict.json()) as { error: string }).error).toBe(
				"request_id_conflict",
			);
			expect(counts(daemon)).toEqual(beforeReplay);

			const revoke = await deleteGrant(daemon, created.grant.id);
			expect(revoke.status).toBe(200);
			expect(await revoke.json()).toEqual({ revoked: true });
			const afterRevoke = counts(daemon);
			const replayAfterRevoke = await postGrant(daemon, body);
			expect(replayAfterRevoke.status).toBe(201);
			const replayed = (await replayAfterRevoke.json()) as GrantBody;
			expect(replayed.grant.id).toBe(created.grant.id);
			expect(replayed.grant.revokedAt).not.toBeNull();
			expect(counts(daemon)).toEqual(afterRevoke);
		});
	});

	test("a new requestId dedupes to a live always grant and distinct once requestIds mint distinct grants", async () => {
		await withDaemon(async (daemon) => {
			const projectId = await createProject(daemon, "dedupe-project");
			const payload = { scope: "always", capability: "edit", projectId };
			const first = await postGrant(daemon, {
				requestId: "request-always-0001",
				...payload,
			});
			expect(first.status).toBe(201);
			const grant = ((await first.json()) as GrantBody).grant;
			const beforeSecond = counts(daemon);
			const second = await postGrant(daemon, {
				requestId: "request-always-0002",
				...payload,
			});
			expect(second.status).toBe(201);
			expect(((await second.json()) as GrantBody).grant.id).toBe(grant.id);
			const afterSecond = counts(daemon);
			expect(afterSecond.grants).toBe(beforeSecond.grants);
			expect(afterSecond.requests).toBe(beforeSecond.requests + 1);
			const mappings = daemon.store.sqlite
				.query("SELECT grant_id FROM grant_request WHERE request_id IN (?, ?);")
				.all("request-always-0001", "request-always-0002") as Array<{ grant_id: string }>;
			expect(mappings.map((row) => row.grant_id)).toEqual([grant.id, grant.id]);

			const revoke = await deleteGrant(daemon, grant.id);
			expect(revoke.status).toBe(200);
			const third = await postGrant(daemon, {
				requestId: "request-always-0003",
				...payload,
			});
			expect(third.status).toBe(201);
			const newGrant = ((await third.json()) as GrantBody).grant;
			expect(newGrant.id).not.toBe(grant.id);
			const afterThird = counts(daemon);
			expect(afterThird.grants).toBe(afterSecond.grants + 1);

			const replayOriginal = await postGrant(daemon, {
				requestId: "request-always-0001",
				...payload,
			});
			expect(replayOriginal.status).toBe(201);
			const original = (await replayOriginal.json()) as GrantBody;
			expect(original.grant.id).toBe(grant.id);
			expect(original.grant.revokedAt).not.toBeNull();
			expect(counts(daemon)).toEqual(afterThird);

			const onceA = await postGrant(daemon, {
				requestId: "request-once-aaa1",
				scope: "once",
				capability: "read",
				projectId,
			});
			const onceB = await postGrant(daemon, {
				requestId: "request-once-bbb1",
				scope: "once",
				capability: "read",
				projectId,
			});
			expect(onceA.status).toBe(201);
			expect(onceB.status).toBe(201);
			const idA = ((await onceA.json()) as GrantBody).grant.id;
			const idB = ((await onceB.json()) as GrantBody).grant.id;
			expect(idA).not.toBe(idB);
			expect(counts(daemon).grants).toBe(afterThird.grants + 2);
		});
	});

	test("domain refusals: session scope, merge scope and unknown project write nothing", async () => {
		await withDaemon(async (daemon) => {
			const projectId = await createProject(daemon, "refusal-project");
			const before = counts(daemon);

			const session = await postGrant(daemon, {
				requestId: "request-session-01",
				scope: "session",
				capability: "edit",
				projectId,
				sessionId: "ses_1",
			});
			expect(session.status).toBe(422);
			expect(((await session.json()) as { error: string }).error).toBe(
				"session_scope_unavailable",
			);

			const mergeAlways = await postGrant(daemon, {
				requestId: "request-merge-01",
				scope: "always",
				capability: "merge",
				projectId,
			});
			expect(mergeAlways.status).toBe(422);
			expect(((await mergeAlways.json()) as { error: string }).error).toBe(
				"merge_grant_scope",
			);

			const mergeSession = await postGrant(daemon, {
				requestId: "request-merge-02",
				scope: "session",
				capability: "merge",
				projectId,
				sessionId: "ses_1",
			});
			expect(mergeSession.status).toBe(422);
			expect(((await mergeSession.json()) as { error: string }).error).toBe(
				"session_scope_unavailable",
			);

			const unknownProject = await postGrant(daemon, {
				requestId: "request-missing-01",
				scope: "once",
				capability: "edit",
				projectId: "prj_missing",
			});
			expect(unknownProject.status).toBe(404);
			expect(((await unknownProject.json()) as { error: string }).error).toBe(
				"project_not_found",
			);
			expect(counts(daemon)).toEqual(before);
		});
	});

	test("strict bodies reject extra keys and field bounds with issues paths", async () => {
		await withDaemon(async (daemon) => {
			const projectId = await createProject(daemon, "strict-project");
			const before = counts(daemon);
			const base = {
				requestId: "request-strict-01",
				scope: "once",
				capability: "edit",
				projectId,
			};
			const cases: Array<{ body: Record<string, unknown>; path: string }> = [
				{ body: { ...base, origin: "operator" }, path: "origin" },
				{ body: { ...base, grantId: "grt_x" }, path: "grantId" },
				{ body: { ...base, spentAt: "2026-12-29T00:00:00.000Z" }, path: "spentAt" },
				{ body: { ...base, requestId: "short" }, path: "requestId" },
				{ body: { ...base, requestId: "r".repeat(129) }, path: "requestId" },
				{ body: { ...base, scope: "forever" }, path: "scope" },
				{ body: { ...base, capability: "admin" }, path: "capability" },
				{ body: { requestId: "request-strict-02", scope: "once", capability: "edit" }, path: "projectId" },
			];
			for (const entry of cases) {
				const response = await postGrant(daemon, entry.body);
				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					issues: Array<{ path: string }>;
				};
				expect(body.error).toBe("invalid_request");
				expect(body.issues.some((issue) => issue.path === entry.path)).toBe(true);
			}
			const combined = await postGrant(daemon, {
				...base,
				origin: "operator",
				grantId: "grt_x",
				spentAt: "2026-12-29T00:00:00.000Z",
			});
			expect(combined.status).toBe(400);
			const combinedBody = (await combined.json()) as {
				issues: Array<{ path: string }>;
			};
			for (const key of ["origin", "grantId", "spentAt"]) {
				expect(combinedBody.issues.some((issue) => issue.path === key)).toBe(true);
			}
			expect(counts(daemon)).toEqual(before);
		});
	});
});

describe("DELETE /api/grants/:id", () => {
	test("revokes a live grant once, is idempotent, and ignores spent grants", async () => {
		await withDaemon(async (daemon) => {
			const projectId = await createProject(daemon, "revoke-project");
			const createdResponse = await postGrant(daemon, {
				requestId: "request-revoke-01",
				scope: "once",
				capability: "edit",
				projectId,
			});
			const created = ((await createdResponse.json()) as GrantBody).grant;
			const beforeRevoke = counts(daemon);

			const response = await deleteGrant(daemon, created.id);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ revoked: true });
			const row = daemon.store.sqlite
				.query("SELECT * FROM auth_grant WHERE id = ?;")
				.get(created.id) as { revoked_at: string | null };
			expect(row.revoked_at).not.toBeNull();
			const auditRows = daemon.store.sqlite
				.query("SELECT * FROM effect_audit WHERE action = 'grant.revoke';")
				.all() as Array<Record<string, unknown>>;
			expect(auditRows.length).toBe(1);
			expect(auditRows[0]).toMatchObject({
				origin: "operator",
				outcome: "completed",
				grant_id: null,
				target: `grant:${created.id}`,
			});
			const afterRevoke = counts(daemon);

			const repeat = await deleteGrant(daemon, created.id);
			expect(repeat.status).toBe(200);
			expect(await repeat.json()).toEqual({ revoked: true });
			const rowAfter = daemon.store.sqlite
				.query("SELECT revoked_at FROM auth_grant WHERE id = ?;")
				.get(created.id) as { revoked_at: string | null };
			expect(rowAfter.revoked_at).toBe(row.revoked_at);
			expect(counts(daemon)).toEqual(afterRevoke);

			const unknown = await deleteGrant(daemon, "grt_missing");
			expect(unknown.status).toBe(404);
			expect(((await unknown.json()) as { error: string }).error).toBe("grant_not_found");
			expect(counts(daemon)).toEqual(afterRevoke);

			const spentResponse = await postGrant(daemon, {
				requestId: "request-revoke-spent",
				scope: "once",
				capability: "read",
				projectId,
			});
			const spentGrant = ((await spentResponse.json()) as GrantBody).grant;
			daemon.store.sqlite
				.query("UPDATE auth_grant SET spent_at = ? WHERE id = ?;")
				.run(new Date().toISOString(), spentGrant.id);
			const beforeSpentRevoke = counts(daemon);
			const spentRevoke = await deleteGrant(daemon, spentGrant.id);
			expect(spentRevoke.status).toBe(200);
			expect(await spentRevoke.json()).toEqual({ revoked: true });
			const spentRow = daemon.store.sqlite
				.query("SELECT revoked_at, spent_at FROM auth_grant WHERE id = ?;")
				.get(spentGrant.id) as { revoked_at: string | null; spent_at: string | null };
			expect(spentRow.revoked_at).toBeNull();
			expect(spentRow.spent_at).not.toBeNull();
			expect(counts(daemon)).toEqual(beforeSpentRevoke);
			expect(beforeRevoke.audits["grant.revoke"]).toBeUndefined();
		});
	});
});
