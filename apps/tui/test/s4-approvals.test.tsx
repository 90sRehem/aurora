import { describe, expect, test } from "bun:test";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import type {
	Approval,
	ConfigView,
	HealthResponse,
	Project,
	Session,
	ThemePalette,
} from "@aurora/contracts";
import { TuiApp } from "../src/app/index";
import {
	ApiRequestError,
	type AuroraClient,
	type CreateSessionInput,
	type SseEvent,
	type UpdateSessionInput,
} from "../src/shared/index";

const palette: ThemePalette = {
	bg: "#1e1e2e", bgAlt: "#181825", surface: "#313244", surfaceAlt: "#45475a",
	border: "#6c7086", borderMuted: "#585b70", fg: "#cdd6f4", fgMuted: "#a6adc8",
	fgDim: "#7f849c", accent: "#89b4fa", selectionBg: "#45475a", selectionFg: "#cdd6f4",
	success: "#a6e3a1", warning: "#f9e2af", error: "#f38ba8", info: "#89dceb",
	diffAdded: "#a6e3a1", diffRemoved: "#f38ba8",
};

function makeConfig(): ConfigView {
	return {
		revision: 1,
		theme: {
			activeTheme: "catppuccin-mocha", name: "catppuccin-mocha", source: "preset",
			mode: "dark", palette, backgroundMode: "theme", error: null,
		},
		background: {
			mode: "theme", resolved: palette.bg,
			surfaces: {
				sidebar: {
					left: { background: "", visible: true, width: 26 },
					right: { background: "", visible: true, width: 42 },
				},
				center: { background: "" }, status_bar: { background: "" },
			},
		},
		keymap: {}, workspace: { projectsRoot: "~/Projects" },
		ui: { leaderUi: "both", terminalTimeoutSeconds: 600 },
		overrideActive: false, errors: [],
	};
}

function makeProject(id = "prj_1", name = "aurora"): Project {
	return {
		id, name, rootPath: "/tmp/project", defaultBranch: "main", approvalPolicy: "ask",
		status: "active", createdAt: "2026-12-30T09:00:00.000Z",
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: "ses_a", projectId: "prj_1", cwd: "/tmp/project", title: "Sessão A",
		modelRef: "opencode-go/deepseek-v4.1-flash", thinkingLevel: "high",
		permissionMode: "ask", status: "open", executorState: "ready",
		forkedFromSessionId: null, forkedAtSeq: null, headSeq: 0, activeTurnId: null,
		lastActiveAt: "2026-12-30T10:00:00.000Z", createdAt: "2026-12-30T09:00:00.000Z",
		closedAt: null, settled: false, agentState: "idle", context: null, worktree: null,
		...overrides,
	};
}

function makeApproval(overrides: Partial<Approval> = {}): Approval {
	return {
		id: "apr_1", kind: "tool_permission", sourceType: "session", sourceId: "ses_a",
		sourceTurnId: null, title: "bash command", prompt: "Allow this shell command?",
		options: null, preview: "[\"bash\",\"-lc\",\"bun test\"]", inspectable: true,
		isolation: "none", status: "pending", resolutionAction: null, resolutionNote: null,
		resolvedAt: null, createdAt: "2026-12-30T10:00:00.000Z", rev: 1,
		allowedScopes: ["once"], root: { kind: "project", path: "/tmp/project" },
		digest: "digest-1", ...overrides,
	};
}

type ResolveCall = { id: string; input: { action: string; digest: string; grantScope?: string; note?: string } };

class ApprovalFakeClient implements AuroraClient {
	config = makeConfig();
	sessions: Session[] = [makeSession()];
	projects: Project[] = [makeProject()];
	approvals: Approval[] = [];
	resolveCalls: ResolveCall[] = [];
	resolveError: Error | null = null;
	health: HealthResponse = {
		status: "ok", protocolVersion: 2, instanceId: "inst-1", pid: 1, uptimeMs: 1,
		activeSessions: 0, pendingApprovals: 0,
	};
	approvalHandlers: Array<(event: SseEvent) => void> = [];
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	daemonHandlers: Array<(event: SseEvent) => void> = [];

	async getHealth() { return { ...this.health }; }
	async getConfig() { return this.config; }
	async getSessions() { return [...this.sessions]; }
	async getProjects() { return [...this.projects]; }
	async getApprovals() {
		return {
			approvals: [...this.approvals],
			pendingCount: this.approvals.length,
			rev: 0,
		};
	}
	async createSession(input: CreateSessionInput): Promise<Session> {
		const created = makeSession({ id: `ses_${this.sessions.length + 1}`, cwd: input.cwd ?? "/tmp" });
		this.sessions = [...this.sessions, created];
		return created;
	}
	async createProject(input: { name: string; rootPath: string }): Promise<Project> {
		return makeProject(`prj_${this.projects.length + 1}`, input.name);
	}
	async getFiles(input: { scope: "projects_root" | "project" | "session"; id?: string; path?: string }) {
		return {
			root: { kind: input.scope, label: "main", path: "/tmp/project" },
			path: input.path ?? "",
			entries: [],
			truncated: false,
		};
	}
	async getFilesContent(input: { path: string }) {
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async getSessionRoot() {
		return { root: { kind: "project", path: "/tmp/project", label: "main" } };
	}
	async updateSession(id: string, input: UpdateSessionInput): Promise<Session> {
		return { ...(this.sessions.find((session) => session.id === id) ?? makeSession()), ...input };
	}
	async resolveApproval(id: string, input: ResolveCall["input"]): Promise<Approval> {
		this.resolveCalls.push({ id, input });
		if (this.resolveError !== null) throw this.resolveError;
		const found = this.approvals.find((approval) => approval.id === id) ?? makeApproval({ id });
		return { ...found, status: "approved" };
	}
	async sendMessage() {
		return {
			requestId: "r", execKey: "e", turnId: "t", seq: 1,
			acceptedStatus: "running" as const, currentStatus: "running" as const, error: null,
		};
	}
	async abortSession() {}
	async closeSession(id: string) { return this.sessions.find((session) => session.id === id) ?? makeSession(); }
	async forkSession(id: string) { return this.sessions.find((session) => session.id === id) ?? makeSession(); }
	async updateTheme() {}
	openSessionEvents(sessionId: string, _after: number | null, onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.sessionHandlers.push({ id: sessionId, onEvent });
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openApprovalEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.approvalHandlers.push(onEvent);
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openDaemonEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.daemonHandlers.push(onEvent);
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	emitApproval(event: string, data: unknown): void {
		for (const handler of this.approvalHandlers) handler({ event, data, rawData: "{}" });
	}
	emitSession(sessionId: string, event: string, data: unknown): void {
		for (const handler of this.sessionHandlers) {
			if (handler.id === sessionId) handler.onEvent({ event, data, rawData: "{}" });
		}
	}
}

const opts = { width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true } as const;

async function actNow(fn: () => void | Promise<void>, waitMs = 5): Promise<void> {
	await act(async () => {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	});
}

describe("S4 Needs You, arming, Fleet Jump and badges", () => {
	test("approval_created keeps focus/mode/composer and shows card details in createdAt order", async () => {
		const client = new ApprovalFakeClient();
		const worktreeSession = makeSession({
			id: "ses_b",
			title: "Sessão B",
			worktree: { provider: "fob", path: "/tmp/wt-2", label: "fob#2", state: "leased", reason: null },
		});
		client.sessions = [makeSession(), worktreeSession];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(async () => {
				await setup.mockInput.typeText("rascunho");
			});
			await setup.waitForFrame((text) => text.includes("rascunho"));
			const first = makeApproval({
				id: "apr_late",
				createdAt: "2026-12-30T10:05:00.000Z",
				preview: "late \x1b]52;c;QQ==\x07 preview",
				root: { kind: "project", path: "/tmp/project" },
			});
			const second = makeApproval({
				id: "apr_early",
				sourceId: "ses_b",
				createdAt: "2026-12-30T10:01:00.000Z",
				title: "write node_modules/x",
				allowedScopes: ["once", "session"],
				root: { kind: "worktree", path: "/tmp/wt-2" },
				preview: "early preview",
				digest: "digest-2",
			} as Partial<Approval>);
			await actNow(() => client.emitApproval("approval_created", first));
			await actNow(() => client.emitApproval("approval_created", second));
			const frame = await setup.waitForFrame((text) => text.includes("Needs You 2"));
			expect(frame).toContain("◨ 2");
			expect(frame).toContain("INSERT: digite");
			expect(frame).toContain("rascunho");
			expect(frame).toContain("shell · once (aurora / main)");
			expect(frame).toContain("write · once (aurora / fob#2)");
			expect(frame).toContain("late  preview");
			expect(frame).not.toContain("]52;c;QQ==");
			expect(frame).toContain("em: main /tmp/project");
			expect(frame).toContain("em: wt /tmp/wt-2");
			expect(frame).toContain("[a] Aprovar");
			expect(frame).toContain("[d] Recusar");
			expect(frame).toContain("[r] Nota");
			expect(frame).toContain("[s] Sessão");
			const earlyIndex = frame.indexOf("early preview");
			const lateIndex = frame.indexOf("late  preview");
			expect(earlyIndex).toBeGreaterThan(-1);
			expect(lateIndex).toBeGreaterThan(earlyIndex);
		} finally {
			await setup.dispose();
		}
	});

	test("arming, single resolve, session scope, note reply and already-resolved notice", async () => {
		const client = new ApprovalFakeClient();
		client.approvals = [
			makeApproval({
				id: "apr_1",
				title: "bash command",
				allowedScopes: ["once"],
				createdAt: "2026-12-30T10:00:00.000Z",
			}),
			makeApproval({
				id: "apr_2",
				title: "write a.txt",
				allowedScopes: ["once", "session"],
				createdAt: "2026-12-30T10:01:00.000Z",
				digest: "digest-2",
			}),
		];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("Needs You 2"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			// ctrl+a focuses Needs You with the oldest card armed for 400ms.
			await actNow(() => setup.mockInput.pressKey("a", { ctrl: true }));
			const focusedFrame = await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			expect(focusedFrame).toContain("shell · once");
			await actNow(() => setup.mockInput.pressKey("a"));
			await actNow(() => {}, 30);
			expect(client.resolveCalls).toEqual([]);
			await actNow(() => {}, 420);
			await actNow(() => setup.mockInput.pressKey("a"));
			await actNow(() => setup.mockInput.pressKey("a"));
			await actNow(() => {}, 30);
			expect(client.resolveCalls).toEqual([
				{ id: "apr_1", input: { action: "approve", digest: "digest-1", grantScope: "once" } },
			]);
			// Focus moved to apr_2, disarmed; wait, s sends session scope because allowed.
			await actNow(() => {}, 420);
			await actNow(() => setup.mockInput.pressKey("s"));
			await actNow(() => {}, 30);
			expect(client.resolveCalls[1]).toEqual({
				id: "apr_2",
				input: { action: "approve", digest: "digest-2", grantScope: "session" },
			});
			// Resolve events remove cards and return focus when empty.
			await actNow(() => client.emitApproval("approval_resolved", { ...makeApproval({ id: "apr_1" }), status: "approved" }));
			await actNow(() => client.emitApproval("approval_resolved", { ...makeApproval({ id: "apr_2" }), status: "approved" }));
			const empty = await setup.waitForFrame((text) => text.includes("✓ Nenhuma aprovação pendente."));
			expect(empty).not.toContain("◨ 2");
			expect(empty).toContain("Needs You 0");
		} finally {
			await setup.dispose();
		}
	});

	test("note field validates 1..2000 chars and sends reply; enter opens the owner session", async () => {
		const client = new ApprovalFakeClient();
		client.sessions = [makeSession(), makeSession({ id: "ses_b", title: "Sessão B", lastActiveAt: "2026-12-30T09:00:00.000Z" })];
		client.approvals = [
			makeApproval({ id: "apr_note", sourceId: "ses_a", preview: "need note", createdAt: "2026-12-30T10:00:00.000Z" }),
			makeApproval({ id: "apr_other", sourceId: "ses_b", preview: "other", createdAt: "2026-12-30T10:01:00.000Z", digest: "digest-2" }),
		];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("Needs You 2"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey("a", { ctrl: true }));
			await setup.waitForFrame((text) => text.includes("need note"));
			await actNow(() => {}, 420);
			await actNow(() => setup.mockInput.pressKey("r"));
			await setup.waitForFrame((text) => text.includes("[enter] enviar · [esc] cancelar"));
			await actNow(() => setup.mockInput.pressEnter());
			const errorFrame = await setup.waitForFrame((text) => text.includes("nota deve ter 1..2000 caracteres"));
			expect(errorFrame).toContain("Nota:");
			await actNow(async () => {
				await setup.mockInput.typeText("ajuste o plano");
			});
			await setup.waitForFrame((text) => text.includes("Nota: ajuste o plano"));
			await actNow(() => setup.mockInput.pressEnter());
			await setup.waitFor(() => client.resolveCalls.length === 1);
			expect(client.resolveCalls[0]).toEqual({
				id: "apr_note",
				input: { action: "reply", digest: "digest-1", note: "ajuste o plano" },
			});
			// Focus moved to the next card; Enter opens its owner session.
			await setup.waitForFrame((text) => text.includes("other"));
			await actNow(() => setup.mockInput.pressEnter());
			const switched = await setup.waitForFrame((text) => text.includes("CHAT · aurora / Sessão B"));
			expect(switched).toContain("Sessão B");
		} finally {
			await setup.dispose();
		}
	});

	test("409 already resolved shows the notice and does not retry", async () => {
		const client = new ApprovalFakeClient();
		client.approvals = [makeApproval({ id: "apr_gone" })];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("Needs You 1"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			client.resolveError = new ApiRequestError(409, "approval_already_resolved", "gone", {
				currentStatus: "approved",
			});
			await actNow(() => setup.mockInput.pressKey("a", { ctrl: true }));
			await actNow(() => {}, 420);
			await actNow(() => setup.mockInput.pressKey("d"));
			const frame = await setup.waitForFrame((text) => text.includes("já resolvida (approved)"));
			expect(frame).toContain("já resolvida (approved)");
			await actNow(() => setup.mockInput.pressKey("d"));
			await actNow(() => {}, 30);
			expect(client.resolveCalls).toHaveLength(1);
			await actNow(() => client.emitApproval("approval_resolved", { ...makeApproval({ id: "apr_gone" }), status: "approved" }));
			await setup.waitForFrame((text) => !text.includes("já resolvida (approved)"));
		} finally {
			await setup.dispose();
		}
	});

	test("Fleet Jump picks needs_input before errored, wraps, opens the right tab and says when empty", async () => {
		const client = new ApprovalFakeClient();
		client.sessions = [
			makeSession({ id: "A", title: "Sessão A", agentState: "needs_input", lastActiveAt: "2026-12-30T10:00:00.000Z" }),
			makeSession({ id: "B", title: "Sessão B", agentState: "errored", lastActiveAt: "2026-12-30T09:00:00.000Z" }),
			makeSession({ id: "C", title: "Sessão C", agentState: "working", lastActiveAt: "2026-12-30T11:00:00.000Z" }),
			makeSession({ id: "D", title: "Settled", agentState: "needs_input", settled: true }),
		];
		client.approvals = [];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			const initial = await setup.waitForFrame((text) => text.includes("⚡ 2 pendentes"));
			expect(initial).toContain("CHAT · aurora / Sessão C");
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			// next scope: ] then a
			await actNow(() => setup.mockInput.pressKey("]"));
			await actNow(() => setup.mockInput.pressKey("a"));
			const jumped = await setup.waitForFrame((text) => text.includes("CHAT · aurora / Sessão A"));
			expect(jumped).toContain("Needs You 0");
			expect(jumped).toContain("NORMAL");
			await actNow(() => setup.mockInput.pressKey("]"));
			await actNow(() => setup.mockInput.pressKey("a"));
			const second = await setup.waitForFrame((text) => text.includes("CHAT · aurora / Sessão B"));
			expect(second).toContain("NORMAL");
			// erase attention sessions -> no pending hint
			client.sessions = [makeSession({ id: "C", title: "Sessão C", agentState: "idle" })];
			await actNow(() =>
				client.daemonHandlers.forEach((handler) =>
					handler({
						event: "snapshot",
						data: { config: client.config, sessions: client.sessions, pendingCount: 0 },
						rawData: "{}",
					}),
				),
			);
			await actNow(() => setup.mockInput.pressKey("]"));
			await actNow(() => setup.mockInput.pressKey("a"));
			const none = await setup.waitForFrame((text) => text.includes("nenhuma sessão pendente"));
			expect(none).not.toContain("⚡");
		} finally {
			await setup.dispose();
		}
	});
});
