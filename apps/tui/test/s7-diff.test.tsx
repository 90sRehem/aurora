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
import type { AuroraClient, DiffResponse, SseEvent } from "../src/shared/index";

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
		theme: { activeTheme: "catppuccin-mocha", name: "catppuccin-mocha", source: "preset", mode: "dark", palette, backgroundMode: "theme", error: null },
		background: { mode: "theme", resolved: palette.bg, surfaces: { sidebar: { left: { background: "", visible: true, width: 26 }, right: { background: "", visible: true, width: 42 } }, center: { background: "" }, status_bar: { background: "" } } },
		keymap: {}, workspace: { projectsRoot: "~/Projects" },
		ui: { leaderUi: "both", terminalTimeoutSeconds: 600 }, overrideActive: false, errors: [],
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: "ses_1", projectId: "prj_1", cwd: "/tmp/project", title: "Sessão A",
		modelRef: "opencode-go/deepseek-v4.1-flash", thinkingLevel: "high", permissionMode: "ask",
		status: "open", executorState: "ready", forkedFromSessionId: null, forkedAtSeq: null,
		headSeq: 0, activeTurnId: null, lastActiveAt: "2026-12-30T10:00:00.000Z",
		createdAt: "2026-12-30T09:00:00.000Z", closedAt: null, settled: false,
		agentState: "idle", context: null, worktree: null, ...overrides,
	};
}

function makeProject(): Project {
	return { id: "prj_1", name: "aurora", rootPath: "/tmp/project", defaultBranch: "main", approvalPolicy: "ask", status: "active", createdAt: "2026-12-30T09:00:00.000Z" };
}

class DiffFakeClient implements AuroraClient {
	session = makeSession();
	diffCalls: string[] = [];
	diffResponse: DiffResponse = {
		files: [
			{ path: "a.txt", status: "M", added: 1, removed: 1, binary: false, contentOmitted: null },
			{ path: "new.ts", status: "?", added: 2, removed: 0, binary: false, contentOmitted: null },
		],
		unifiedDiff: [
			"diff --git a/a.txt b/a.txt",
			"--- a/a.txt",
			"+++ b/a.txt",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"diff --git a/new.ts b/new.ts",
			"new file mode 100644",
			"--- /dev/null",
			"+++ b/new.ts",
			"@@ -0,0 +1,2 @@",
			"+export const n = 1;",
			"+export const m = 2;",
		].join("\n"),
		truncated: false,
		worktreePath: null,
		root: { kind: "project", path: "/tmp/project", label: "main" },
		base: { sha: "a".repeat(40) },
		head: { sha: "b".repeat(40) },
	};
	diffError: { status: number; code: string; body: Record<string, unknown> } | null = null;
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];

	async getHealth(): Promise<HealthResponse> {
		return { status: "ok", protocolVersion: 2, instanceId: "inst-1", pid: 1, uptimeMs: 1, activeSessions: 0, pendingApprovals: 0 };
	}
	async getConfig() { return makeConfig(); }
	async getSessions() { return [this.session]; }
	async getProjects() { return [makeProject()]; }
	async getApprovals() { return { approvals: [] as Approval[], pendingCount: 0, rev: 0 }; }
	async createSession() { return this.session; }
	async createProject() { return makeProject(); }
	async getFiles() {
		return { root: { kind: "project", label: "main", path: "/tmp/project" }, path: "", entries: [], truncated: false };
	}
	async getFilesContent(input: { path: string }) {
		return {
			path: input.path,
			size: 16,
			binary: false,
			contentOmitted: null,
			truncated: false,
			text: "export const n = 1;\n",
		};
	}
	async getSessionRoot() {
		return { root: { kind: "project", path: "/tmp/project", label: "main" } };
	}
	async getSessionDiff(sessionId: string): Promise<DiffResponse> {
		this.diffCalls.push(sessionId);
		if (this.diffError !== null) {
			const { ApiRequestError } = await import("../src/shared/api");
			throw new ApiRequestError(
				this.diffError.status,
				this.diffError.code,
				this.diffError.code,
				this.diffError.body,
			);
		}
		return this.diffResponse;
	}
	async updateSession() { return this.session; }
	async resolveApproval(): Promise<Approval> {
		return {
			id: "apr", kind: "tool_permission", sourceType: "session", sourceId: "ses_1", sourceTurnId: null,
			title: "x", prompt: "x", options: null, preview: "", inspectable: true, isolation: "none",
			status: "approved", resolutionAction: null, resolutionNote: null, resolvedAt: null,
			createdAt: "2026-12-30T10:00:00.000Z", rev: 1, allowedScopes: ["once"],
			root: { kind: "project", path: "/tmp/project" }, digest: "d",
		};
	}
	async sendMessage() {
		return { requestId: "r", execKey: "e", turnId: "t", seq: 1, acceptedStatus: "running" as const, currentStatus: "running" as const, error: null };
	}
	async abortSession() {}
	async closeSession() { return this.session; }
	async forkSession() { return this.session; }
	async updateTheme() {}
	openSessionEvents(sessionId: string, _after: number | null, onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		this.sessionHandlers.push({ id: sessionId, onEvent });
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openApprovalEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openDaemonEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	emitSession(event: string, data: unknown): void {
		for (const handler of this.sessionHandlers) {
			handler.onEvent({ event, data, rawData: "{}" });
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

async function waitFrame(
	setup: Awaited<ReturnType<typeof testRender>>,
	predicate: (frame: string) => boolean,
	timeoutMs = 2500,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let frame = "";
	while (Date.now() < deadline) {
		await actNow(() => {}, 20);
		await setup.renderOnce();
		frame = setup.captureCharFrame();
		if (predicate(frame)) return frame;
	}
	throw new Error(`timed out; last=${frame.slice(0, 500)}`);
}

describe("S7 Diff tab and diff_card", () => {
	test("opens Diff, lists files, switches selected file, shows its unified diff and opens editor", async () => {
		const client = new DiffFakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await setup.waitForFrame((text) => text.includes("[d] Diff"));
			await actNow(() => setup.mockInput.pressKey("d"));
			const frame = await waitFrame(
				setup,
				(text) => text.includes("a.txt +1 -1") && text.includes("new.ts +2 -0"),
			);
			expect(frame).toContain("Diff (2)");
			expect(frame).toContain("+new");
			expect(frame).toContain("a.txt");
			expect(client.diffCalls.length).toBeGreaterThan(0);
			// j changes the selected file and the diff pane follows it.
			await actNow(() => setup.mockInput.pressKey("j"));
			const second = await waitFrame(setup, (text) => text.includes("+export const n = 1;"));
			expect(second).toContain("new.ts +2 -0");
			// e opens the selected file in the editor preview.
			await actNow(() => setup.mockInput.pressKey("e"));
			const editor = await waitFrame(setup, (text) => text.includes("new.ts · somente leitura"));
			expect(editor).toContain("export const n = 1;");
		} finally {
			await setup.dispose();
		}
	});

	test("shows Sem diff: <reason> on diff_unavailable and refetches on turn settle and diff_card", async () => {
		const client = new DiffFakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			client.diffError = {
				status: 409,
				code: "diff_unavailable",
				body: { error: "diff_unavailable", reason: "no_git_root" },
			};
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await setup.waitForFrame((text) => text.includes("[d] Diff"));
			await actNow(() => setup.mockInput.pressKey("d"));
			const empty = await waitFrame(setup, (text) => text.includes("Sem diff: no_git_root"));
			expect(empty).toContain("Diff (0)");
			const callsBefore = client.diffCalls.length;
			client.diffError = null;
			await actNow(() =>
				client.emitSession("turn", {
					id: "trn_1",
					sessionId: "ses_1",
					status: "confirmed",
					modelRef: "opencode-go/deepseek-v4.1-flash",
					thinkingLevel: "high",
					providerCalls: 1,
					errorReason: null,
					usage: null,
					rev: 2,
					createdAt: "2026-12-30T10:00:00.000Z",
					startedAt: "2026-12-30T10:00:00.000Z",
					finishedAt: "2026-12-30T10:00:00.000Z",
				}),
			);
			await waitFrame(setup, (text) => text.includes("a.txt +1 -1"));
			expect(client.diffCalls.length).toBeGreaterThan(callsBefore);
			const callsAfterTurn = client.diffCalls.length;
			client.diffResponse = {
				...client.diffResponse,
				files: [
					{ path: "a.txt", status: "M", added: 1, removed: 1, binary: false, contentOmitted: null },
				],
			};
			await actNow(() =>
				client.emitSession("entry", {
					seq: 1,
					turnId: "trn_1",
					role: "system",
					kind: "diff_card",
					partial: false,
					payload: { title: "1 arquivos alterados", diff: "diff --git a/a.txt b/a.txt", truncated: false },
					createdAt: "2026-12-30T10:00:00.000Z",
				}),
			);
			await waitFrame(setup, (text) => text.includes("▸ 1 arquivos alterados"));
			expect(client.diffCalls.length).toBeGreaterThan(callsAfterTurn);
			// Focus chat in NORMAL; enter expands the card and shows its diff.
			await actNow(() => setup.mockInput.pressKey(" "));
			await actNow(() => setup.mockInput.pressKey("c"));
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressEnter());
			const expanded = await waitFrame(setup, (text) => text.includes("▾ 1 arquivos alterados"));
			expect(expanded).toContain("diff --git a/a.txt b/a.txt");
		} finally {
			await setup.dispose();
		}
	});
});
