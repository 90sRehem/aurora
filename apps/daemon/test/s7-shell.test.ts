import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createComposedPrepare, composedMigrations, composedRecoveryHooks } from "../src/app/compose";
import { startDaemon } from "../src/app/daemon-lifecycle";
import { createAuthority, type Authority } from "../src/entities/authority";
import { createRegisterProject } from "../src/features/register-project";
import { createShellRunner, type ProjectRootResolver } from "../src/shared/adapters";
import {
	EffectIndeterminate,
	shellTarget,
} from "../src/shared/effect-context";
import { createRedactor } from "../src/shared/redaction";
import { sanitizedGitEnv } from "../src/shared/git";
import { openStore, runMigrations, unitOfWork, type Store } from "../src/shared/store";
import { testRoot, waitFor } from "./support";

function makeRepo(name: string): string {
	const path = join(testRoot(), `${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(path, { recursive: true });
	const run = (args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: path,
			env: sanitizedGitEnv(process.env),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) throw new Error(result.stderr);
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

function shellWorld(options: { readonly rootIdentityOverride?: string } = {}): {
	readonly store: Store;
	readonly authority: Authority;
	readonly projectId: string;
	readonly repo: string;
	readonly resolveProject: ProjectRootResolver;
	readonly mintGrant: (argv: readonly string[], approvalId: string) => void;
} {
	const profileDir = join(testRoot(), `s7-profile-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	mkdirSync(profileDir, { recursive: true });
	const store = openStore(join(profileDir, "aurora.sqlite"), composedMigrations().length);
	runMigrations({ store, migrations: composedMigrations(), profileDir, instanceId: "s7" });
	const authority = createAuthority({ store });
	const projectService = createRegisterProject({ store, authority });
	const repo = makeRepo("s7-repo");
	const project = projectService.register({ name: `s7-project-${Date.now()}`, rootPath: repo });
	const stats = spawnSync(
		process.execPath,
		["-e", `const fs=require('fs');const s=fs.statSync(${JSON.stringify(repo)},{bigint:true});process.stdout.write(s.birthtimeNs===0n?String(s.ino):s.ino+':'+s.birthtimeNs);`],
		{ encoding: "utf8" },
	);
	const identity = options.rootIdentityOverride ?? stats.stdout;
	const resolveProject: ProjectRootResolver = (projectId) =>
		projectId === project.id ? { rootPath: repo, rootIdentity: identity } : null;
	const mintGrant = (argv: readonly string[], approvalId: string) => {
		// ensure a session row exists for FK
		store.sqlite
			.query(
				"INSERT OR IGNORE INTO session (id, project_id, cwd, title, model_ref, thinking_level, permission_mode, status, executor_ref, executor_state, forked_from_session_id, forked_at_seq, rev, last_active_at, created_at, closed_at) VALUES ('ses_shell', ?, ?, '', 'faux/faux-1', 'high', 'ask', 'open', NULL, 'ready', NULL, NULL, 0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', NULL);",
			)
			.run(project.id, repo);
		unitOfWork(store, (tx) => {
			authority.mintSessionGrant(tx, {
				projectId: project.id,
				sessionId: "ses_shell",
				capability: "shell",
				scope: "once",
				provenance: "approval",
				boundApprovalId: approvalId,
				boundTarget: shellTarget(project.id, argv),
			});
		});
	};
	return { store, authority, projectId: project.id, repo, resolveProject, mintGrant };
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
	async next(timeoutMs = 5000): Promise<{ event: string; json: Record<string, unknown> }> {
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
				return { event, json: JSON.parse(data.join("\n")) as Record<string, unknown> };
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

describe("S7 shell runner", () => {
	test("refuses wrong argv, wrong root identity, aborted signals and reused permits without spawning", async () => {
		const world = shellWorld();
		try {
			const marker = join(testRoot(), "s7-marker");
			const argv = ["sh", "-lc", `touch ${marker}`];
			const approvalId = "apr_s7_refuse";
			world.mintGrant(argv, approvalId);
			const runner = createShellRunner({ resolveProject: world.resolveProject });
			const input = {
				origin: "session" as const,
				projectId: world.projectId,
				sessionId: "ses_shell",
				argv,
				approvalId,
			};
			const wrongArgv = ["sh", "-lc", "true"];
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{ ...input, argv: wrongArgv, approvalId: undefined },
					async (permit) => runner.run(permit, wrongArgv),
				),
			).rejects.toMatchObject({ code: "bound_grant_missing" });

			let secondError: unknown;
			await world.authority.runExternal(
				"shell.exec",
				{ ...input, argv },
				async (permit) => {
					await expect(runner.run(permit, argv)).resolves.toMatchObject({ exitCode: 0 });
					try {
						await runner.run(permit, argv);
					} catch (error) {
						secondError = error;
					}
					return "done";
				},
			);
			// first run was for wrongArgv? We created a separate grant below.
			expect(secondError).toMatchObject({ code: "permit_reused" });

			const brokenWorld = shellWorld({ rootIdentityOverride: "0:0" });
			try {
				const brokenRunner = createShellRunner({ resolveProject: brokenWorld.resolveProject });
				const brokenArgv = ["true"];
				const brokenApproval = "apr_s7_broken";
				brokenWorld.mintGrant(brokenArgv, brokenApproval);
				await expect(
					brokenWorld.authority.runExternal(
						"shell.exec",
						{
							origin: "session",
							projectId: brokenWorld.projectId,
							sessionId: "ses_shell",
							argv: brokenArgv,
							approvalId: brokenApproval,
						},
						async (permit) => brokenRunner.run(permit, brokenArgv),
					),
				).rejects.toMatchObject({ code: "project_root_changed" });
			} finally {
				brokenWorld.store.sqlite.close();
			}
		} finally {
			world.store.sqlite.close();
		}
	});

	test("runner refuses wrong argv and an already-aborted signal without spawning, and uses the project cwd", async () => {
		const world = shellWorld();
		try {
			const runner = createShellRunner({ resolveProject: world.resolveProject });
			const argv = ["true"];
			const approvalId = "apr_s7_adapter_equiv";
			world.mintGrant(argv, approvalId);
			const marker = join(testRoot(), "s7-runner-marker");
			await world.authority.runExternal(
				"shell.exec",
				{
					origin: "session",
					projectId: world.projectId,
					sessionId: "ses_shell",
					argv,
					approvalId,
				},
				async (permit) => {
					await expect(runner.run(permit, ["touch", marker])).rejects.toMatchObject({
						code: "permit_mismatch",
					});
					return "done";
				},
			);
			expect(existsSync(marker)).toBe(false);

			const abortedArgv = ["sh", "-lc", `touch ${marker}`];
			const abortedApproval = "apr_s7_aborted";
			world.mintGrant(abortedArgv, abortedApproval);
			const controller = new AbortController();
			controller.abort();
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{
						origin: "session",
						projectId: world.projectId,
						sessionId: "ses_shell",
						argv: abortedArgv,
						approvalId: abortedApproval,
					},
					async (permit) => runner.run(permit, abortedArgv, controller.signal),
				),
			).rejects.toMatchObject({ code: "aborted" });
			expect(existsSync(marker)).toBe(false);

			const pwdArgv = ["pwd"];
			const pwdApproval = "apr_s7_pwd";
			world.mintGrant(pwdArgv, pwdApproval);
			const pwd = await world.authority.runExternal(
				"shell.exec",
				{
					origin: "session",
					projectId: world.projectId,
					sessionId: "ses_shell",
					argv: pwdArgv,
					approvalId: pwdApproval,
				},
				async (permit) => runner.run(permit, pwdArgv),
			);
			expect(pwd.stdout.trim()).toBe(world.repo);
		} finally {
			world.store.sqlite.close();
		}
	});

	test("enforces environment, group kill, output cap with redaction and timeout audit", async () => {
		const world = shellWorld();
		try {
			const canary = "CANARY_SHELL_SECRET_123456";
			const redactor = createRedactor([canary]);
			const runner = createShellRunner({
				resolveProject: world.resolveProject,
				redactor,
				timeoutMs: 150,
				killGraceMs: 100,
			});
			const envArgv = ["env"];
			const envApproval = "apr_s7_env";
			world.mintGrant(envArgv, envApproval);
			const envResult = await world.authority.runExternal(
				"shell.exec",
				{
					origin: "session",
					projectId: world.projectId,
					sessionId: "ses_shell",
					argv: envArgv,
					approvalId: envApproval,
				},
				async (permit) => runner.run(permit, envArgv),
			);
			const keys = envResult.stdout
				.trim()
				.split("\n")
				.map((line) => line.split("=")[0]);
			expect(keys.every((key) => ["PATH", "HOME", "LANG", "TERM"].includes(key ?? ""))).toBe(true);
			expect(envResult.stdout).toContain("TERM=dumb");

			const pidFile = join(testRoot(), "s7-child.pid");
			const groupArgv = ["sh", "-lc", `sleep 600 & echo $! > ${pidFile}; wait`];
			const groupApproval = "apr_s7_group";
			world.mintGrant(groupArgv, groupApproval);
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{
						origin: "session",
						projectId: world.projectId,
						sessionId: "ses_shell",
						argv: groupArgv,
						approvalId: groupApproval,
					},
					async (permit) => runner.run(permit, groupArgv),
				),
			).rejects.toBeInstanceOf(EffectIndeterminate);
			await waitFor(() => existsSync(pidFile), 1000, 10);
			const childPid = Number(readFileSync(pidFile, "utf8").trim());
			await waitFor(() => {
				try {
					process.kill(childPid, 0);
					return false;
				} catch {
					return true;
				}
			}, 2000, 20);
			const audit = world.store.sqlite
				.query("SELECT outcome, reason FROM effect_audit WHERE action = 'shell.exec' AND target = ? ORDER BY created_at DESC LIMIT 1;")
				.get(shellTarget(world.projectId, groupArgv)) as { outcome: string; reason: string };
			expect(audit).toEqual({ outcome: "unknown", reason: "indeterminate" });

			const hugeArgv = [
				"sh",
				"-lc",
				`head -c 2000000 /dev/zero | tr '\\0' 'a'; printf '%s' '${canary}'`,
			];
			const hugeApproval = "apr_s7_huge";
			world.mintGrant(hugeArgv, hugeApproval);
			const hugeRunner = createShellRunner({
				resolveProject: world.resolveProject,
				redactor,
				timeoutMs: 5000,
			});
			const huge = await world.authority.runExternal(
				"shell.exec",
				{
					origin: "session",
					projectId: world.projectId,
					sessionId: "ses_shell",
					argv: hugeArgv,
					approvalId: hugeApproval,
				},
				async (permit) => hugeRunner.run(permit, hugeArgv),
			);
			const combined = huge.stdout + huge.stderr;
			expect(Buffer.byteLength(combined, "utf8")).toBeLessThanOrEqual(1024 * 1024);
			expect(combined).toContain("truncated");
			expect(combined).toContain("[redacted:aurora]");
			expect(combined).not.toContain(canary);
		} finally {
			world.store.sqlite.close();
		}
	}, 10000);

	test("phase 1 requires the exact bound once grant for shell.exec", async () => {
		const world = shellWorld();
		try {
			const argv = ["true"];
			const approvalId = "apr_s7_phase";
			world.store.sqlite
				.query(
					"INSERT INTO auth_grant (id, scope, capability, project_id, session_id, spent_at, revoked_at, created_at, provenance, orphan_session_ref, bound_target, bound_approval_id) VALUES ('grt_manual_shell', 'always', 'shell', ?, NULL, NULL, NULL, '2026-12-30T00:00:00.000Z', 'manual', NULL, NULL, NULL);",
				)
				.run(world.projectId);
			const input = {
				origin: "session" as const,
				projectId: world.projectId,
				sessionId: "ses_shell",
				argv,
			};
			await expect(
				world.authority.runExternal("shell.exec", input, async () => "no"),
			).rejects.toMatchObject({ code: "bound_grant_missing" });

			world.store.sqlite
				.query(
					"INSERT INTO session (id, project_id, cwd, title, model_ref, thinking_level, permission_mode, status, executor_ref, executor_state, forked_from_session_id, forked_at_seq, rev, last_active_at, created_at, closed_at) VALUES ('ses_shell', ?, ?, '', 'faux/faux-1', 'high', 'ask', 'open', NULL, 'ready', NULL, NULL, 0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z', NULL);",
				)
				.run(world.projectId, world.repo);
			const grant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: "ses_shell",
					capability: "shell",
					scope: "once",
					provenance: "approval",
					boundApprovalId: approvalId,
					boundTarget: shellTarget(world.projectId, argv),
				}),
			);
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{ ...input, approvalId: "apr_other" },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "bound_grant_missing" });
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{ ...input, approvalId, argv: ["false"] },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "bound_grant_missing" });
			expect(
				await world.authority.runExternal(
					"shell.exec",
					{ ...input, approvalId },
					async () => "yes",
				),
			).toBe("yes");
			const spent = world.store.sqlite
				.query("SELECT spent_at FROM auth_grant WHERE id = ?;")
				.get(grant.id) as { spent_at: string | null };
			expect(spent.spent_at).not.toBeNull();

			const revokedGrant = unitOfWork(world.store, (tx) =>
				world.authority.mintSessionGrant(tx, {
					projectId: world.projectId,
					sessionId: "ses_shell",
					capability: "shell",
					scope: "once",
					provenance: "approval",
					boundApprovalId: "apr_revoked",
					boundTarget: shellTarget(world.projectId, argv),
				}),
			);
			world.store.sqlite
				.query("UPDATE auth_grant SET revoked_at = '2026-12-30T01:00:00.000Z' WHERE id = ?;")
				.run(revokedGrant.id);
			await expect(
				world.authority.runExternal(
					"shell.exec",
					{ ...input, approvalId: "apr_revoked" },
					async () => "no",
				),
			).rejects.toMatchObject({ code: "bound_grant_missing" });
		} finally {
			world.store.sqlite.close();
		}
	});
});

describe("S7 bash tool approval flow", () => {
	test("bash parks for its own approval with full argv, none isolation and warning, then executes", async () => {
		const paths = resolveAuroraPaths({
			...process.env,
			AURORA_DATA_DIR: join(testRoot(), "s7-http-data"),
		});
		mkdirSync(join(paths.piAuthPath, ".."), { recursive: true, mode: 0o700 });
		chmodSync(join(paths.piAuthPath, ".."), 0o700);
		writeFileSync(
			paths.piAuthPath,
			JSON.stringify({ faux: { type: "api_key", key: "CANARY_FAKE_KEY_123456" } }),
			{ mode: 0o600 },
		);
		const faux = fauxProvider({ models: [{ id: "faux-1", name: "Faux 1", reasoning: true }] });
		const longCommand = "x".repeat(65537);
		faux.setResponses([
			() =>
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: "echo hi > out.txt" })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("shell done"),
			() =>
				fauxAssistantMessage(
					[fauxToolCall("bash", { command: longCommand })],
					{ stopReason: "toolUse" },
				),
			() => fauxAssistantMessage("too long"),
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
			const repo = makeRepo("s7-http");
			const project = (await (
				await post("/api/projects", { name: "s7-http", rootPath: repo })
			).json()) as { project: { id: string } };
			const session = (await (
				await post("/api/sessions", { projectId: project.project.id, modelRef: "faux/faux-1" })
			).json()) as { session: { id: string } };
			const eventResponse = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals/events`, {
				headers: { authorization: `Bearer ${daemon.token}` },
				signal: abort.signal,
			});
			const reader = new SseReader(eventResponse.body as unknown as SseBody);
			await reader.next();
			const send = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-s7-bash-0001",
				content: "run command",
			});
			expect(send.status).toBe(202);
			const created = await reader.next();
			expect(created.event).toBe("approval_created");
			const approval = created.json as { id: string; preview: string; isolation: string; prompt: string };
			expect(approval.isolation).toBe("none");
			expect(approval.preview).toContain("bash");
			expect(approval.preview).toContain("-lc");
			expect(approval.preview).toContain("echo hi > out.txt");
			expect(approval.preview).toContain(
				"Runs on this machine as your Linux user, outside any sandbox.",
			);
			const approved = await post(`/api/approvals/${approval.id}/resolve`, { action: "approve" });
			expect(approved.status).toBe(200);
			await waitFor(() => existsSync(join(repo, "out.txt")), 5000, 20);
			expect(readFileSync(join(repo, "out.txt"), "utf8").trim()).toBe("hi");
			await waitFor(async () => {
				const list = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					headers: { authorization: `Bearer ${daemon.token}` },
				});
				const body = (await list.json()) as { sessions: Array<{ id: string; activeTurnId: string | null }> };
				return body.sessions.find((item) => item.id === session.session.id)?.activeTurnId === null;
			}, 5000, 20);

			const tooLong = await post(`/api/sessions/${session.session.id}/messages`, {
				requestId: "req-s7-bash-0002",
				content: "run too long",
			});
			expect(tooLong.status).toBe(202);
			await waitFor(async () => {
				const approvals = await fetch(`http://127.0.0.1:${daemon.port}/api/approvals`, {
					headers: { authorization: `Bearer ${daemon.token}` },
				});
				const body = (await approvals.json()) as { pendingCount: number };
				const sessions = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
					headers: { authorization: `Bearer ${daemon.token}` },
				});
				const sessionBody = (await sessions.json()) as {
					sessions: Array<{ id: string; activeTurnId: string | null; headSeq: number }>;
				};
				const active = sessionBody.sessions.find((item) => item.id === session.session.id);
				return body.pendingCount === 0 && active?.activeTurnId === null && (active?.headSeq ?? 0) >= 6;
			}, 5000, 30);
			const entries = daemon.store.sqlite
				.query("SELECT payload_json FROM session_entry WHERE session_id = ? ORDER BY seq;")
				.all(session.session.id) as Array<{ payload_json: string }>;
			expect(entries.some((entry) => entry.payload_json.includes("command_too_long"))).toBe(true);
			expect(
				(
					daemon.store.sqlite
						.query("SELECT COUNT(*) AS count FROM approval_request WHERE title = 'bash command';")
						.get() as { count: number }
				).count,
			).toBe(1);
			await reader.cancel();
		} finally {
			abort.abort();
			daemon.requestStop(true);
			await daemon.whenStopped;
		}
	}, 10000);
});
