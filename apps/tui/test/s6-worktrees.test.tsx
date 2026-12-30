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
import { ApiRequestError } from "../src/shared/api";
import type { AuroraClient, SseEvent } from "../src/shared/index";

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

class WorktreeFakeClient implements AuroraClient {
	sessions: Session[];
	releaseCalls: Array<{ id: string; input: { discardIgnored?: boolean; confirmDigest?: string } }> = [];
	discardCalls: Array<{
		id: string;
		input: { requestId: string; confirmPath?: string; confirmDigest?: string };
	}> = [];
	discardConfirmBody: Record<string, unknown> = {
		changed: ["new.txt"],
		changedCount: 1,
		unlandedCommits: 0,
		ignored: [{ path: ".env.local", size: 9, sensitive: true }],
		ignoredCount: 1,
		nestedRepositories: [],
		digest: "digest-discard",
	};
	ignoredConfirmBody: Record<string, unknown> = {
		nonDisposable: [{ path: ".env.local", size: 9, ctime: 1, sensitive: true }],
		nonDisposableCount: 1,
		disposableCount: 0,
		nestedRepositories: [],
		digest: "digest-ignored",
	};

	constructor(session: Session) {
		this.sessions = [session];
	}
	async getHealth(): Promise<HealthResponse> {
		return { status: "ok", protocolVersion: 2, instanceId: "inst-1", pid: 1, uptimeMs: 1, activeSessions: 0, pendingApprovals: 0 };
	}
	async getConfig() { return makeConfig(); }
	async getSessions() { return [...this.sessions]; }
	async getProjects() { return [makeProject()]; }
	async getApprovals() { return { approvals: [] as Approval[], pendingCount: 0, rev: 0 }; }
	async createSession() { return makeSession(); }
	async createProject() { return makeProject(); }
	async getFiles() {
		return { root: { kind: "session", label: "fob#1", path: "/tmp/project" }, path: "", entries: [], truncated: false };
	}
	async getFilesContent(input: { path: string }) {
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async getSessionRoot() {
		return { root: { kind: "worktree", path: "/tmp/project", label: "fob#1" } };
	}
	async updateSession() { return makeSession(); }
	async releaseWorktree(id: string, input: { discardIgnored?: boolean; confirmDigest?: string }) {
		this.releaseCalls.push({ id, input });
		if (input.discardIgnored === true && input.confirmDigest === undefined) {
			throw new ApiRequestError(
				409,
				"confirm_required",
				"Confirmation is required.",
				this.ignoredConfirmBody,
			);
		}
		const updated = { ...this.sessions[0], worktree: { provider: "fob", path: "/tmp/project", label: "fob#1", state: "releasing", reason: null } } as Session;
		this.sessions = [updated];
		return updated;
	}
	async discardWorktree(
		id: string,
		input: { requestId: string; confirmPath?: string; confirmDigest?: string },
	) {
		this.discardCalls.push({ id, input });
		if (input.confirmDigest === undefined) {
			throw new ApiRequestError(
				409,
				"confirm_required",
				"Confirmation is required.",
				this.discardConfirmBody,
			);
		}
		const updated = { ...this.sessions[0], worktree: { provider: "fob", path: "/tmp/project", label: "fob#1", state: "released", reason: "discarded" } } as Session;
		this.sessions = [updated];
		return { session: updated, recoveryRef: "refs/aurora/discarded/ses_1/1" };
	}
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
	async closeSession() { return makeSession(); }
	async forkSession() { return makeSession(); }
	async updateTheme() {}
	openSessionEvents(_id: string, _after: number | null, _onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openApprovalEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openDaemonEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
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

async function focusSessions(setup: Awaited<ReturnType<typeof testRender>>): Promise<void> {
	await actNow(() => setup.mockInput.pressEscape());
	await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
	await actNow(() => setup.mockInput.pressKey(" "));
	await waitFrame(setup, (text) => text.includes("[s] Sessions"));
	await actNow(() => setup.mockInput.pressKey("s"));
	await waitFrame(setup, (text) => !text.includes("[s] Sessions"));
}

const preservedIgnored = makeSession({
	status: "closed",
	worktree: {
		provider: "fob",
		path: "/tmp/worktrees/1/repo",
		label: "fob#1",
		state: "preserved",
		reason: "ignored_files",
	},
});

describe("S6 preserved worktree UI", () => {
	test("shows preserved row with path and keys only including I for ignored_files", async () => {
		const client = new WorktreeFakeClient(preservedIgnored);
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			const frame = await waitFrame(setup, (text) => text.includes("⚑ preservada") && text.includes("ignored_files") && text.includes("/tmp/worktrees/1/repo"));
			expect(frame).toContain("/tmp/worktrees/1/repo");
			expect(frame).toContain("[R] liberar");
			expect(frame).toContain("[D]");
			expect(frame).toContain("descartar");
			expect(frame).toContain("[I] liberar");
			expect(frame).toContain("descartando");
		} finally {
			await setup.dispose();
		}
		const dirty = makeSession({
			status: "closed",
			worktree: { provider: "fob", path: "/tmp/worktrees/1/repo", label: "fob#1", state: "preserved", reason: "dirty" },
		});
		const dirtyClient = new WorktreeFakeClient(dirty);
		const dirtySetup = await testRender(
			<TuiApp client={dirtyClient} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			const frame = await waitFrame(dirtySetup, (text) => text.includes("⚑ preservada") && text.includes("dirty"));
			expect(frame).toContain("[R] liberar");
			expect(frame).toContain("[D]");
			expect(frame).not.toContain("[I] liberar");
		} finally {
			await dirtySetup.dispose();
		}
	});

	test("R releases, D runs the two-step digest confirmation, and y disarms for 400ms", async () => {
		let clock = 1000;
		const client = new WorktreeFakeClient(preservedIgnored);
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				now={() => clock}
			/>,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("⚑ preservada") && text.includes("ignored_files") && text.includes("/tmp/worktrees/1/repo"));
			await focusSessions(setup);
			// R releases directly.
			await actNow(() => setup.mockInput.pressKey("r", { shift: true }));
			await waitFrame(setup, () => client.releaseCalls.length === 1);
			expect(client.releaseCalls[0]?.input).toEqual({});
		} finally {
			await setup.dispose();
		}

		clock = 1000;
		const client2 = new WorktreeFakeClient(preservedIgnored);
		const setup2 = await testRender(
			<TuiApp
				client={client2}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				now={() => clock}
			/>,
			opts,
		);
		try {
			await waitFrame(setup2, (text) => text.includes("⚑ preservada") && text.includes("ignored_files") && text.includes("/tmp/worktrees/1/repo"));
			await focusSessions(setup2);
			await actNow(() => setup2.mockInput.pressKey("d", { shift: true }));
			const prompt = await waitFrame(setup2, (text) =>
				text.includes("Descartar /tmp/worktrees/1/repo? [y/N]"),
			);
			expect(prompt).toContain("[sensível] .env.local");
			expect(prompt).toContain("new.txt");
			expect(client2.discardCalls.length).toBe(1);
			// y before the 400ms arm is ignored.
			await actNow(() => setup2.mockInput.pressKey("y"));
			expect(client2.discardCalls.length).toBe(1);
			clock += 401;
			await actNow(() => setup2.mockInput.pressKey("y"));
			await waitFrame(setup2, () => client2.discardCalls.length === 2);
			expect(client2.discardCalls[1]?.input).toMatchObject({
				confirmPath: "/tmp/worktrees/1/repo",
				confirmDigest: "digest-discard",
			});
		} finally {
			await setup2.dispose();
		}
	});

	test("I runs the digest-bound discardIgnored release confirmation", async () => {
		let clock = 1000;
		const client = new WorktreeFakeClient(preservedIgnored);
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				now={() => clock}
			/>,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("⚑ preservada") && text.includes("ignored_files") && text.includes("/tmp/worktrees/1/repo"));
			await focusSessions(setup);
			await actNow(() => setup.mockInput.pressKey("i", { shift: true }));
			const prompt = await waitFrame(setup, (text) =>
				text.includes("Liberar descartando estes ignorados? [y/N]"),
			);
			expect(prompt).toContain("[sensível] .env.local");
			expect(client.releaseCalls.length).toBe(1);
			expect(client.releaseCalls[0]?.input).toEqual({ discardIgnored: true });
			clock += 401;
			await actNow(() => setup.mockInput.pressKey("y"));
			await waitFrame(setup, () => client.releaseCalls.length === 2);
			expect(client.releaseCalls[1]?.input).toEqual({
				discardIgnored: true,
				confirmDigest: "digest-ignored",
			});
		} finally {
			await setup.dispose();
		}
	});
});
