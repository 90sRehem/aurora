import { describe, expect, test } from "bun:test";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	Approval,
	ConfigView,
	HealthResponse,
	ModelInfo,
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

class HandoffFakeClient implements AuroraClient {
	sessions: Session[];
	projects: Project[] = [makeProject()];
	models: ModelInfo[] = [
		{ ref: "faux/second", name: "Second", provider: "faux", contextWindow: 100000, reasoning: false, thinkingLevels: ["low", "high"], available: false },
		{ ref: "opencode-go/deepseek-v4.1-flash", name: "DeepSeek", provider: "opencode-go", contextWindow: 200000, reasoning: true, thinkingLevels: ["low", "medium", "high"], available: true },
	];
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	resyncBySession = new Map<string, Record<string, unknown>>();
	handoffCalls: Array<{ id: string; requestId: string }> = [];
	sent: Array<{ id: string; content: string; mode?: string; turnId?: string }> = [];
	updateCalls: Array<{ id: string; input: Record<string, unknown> }> = [];
	updateError: ApiRequestError | null = null;
	sendError: ApiRequestError | null = null;
	nextSendReceipt: { turnId: string; acceptedStatus: "running" | "queued"; seq: number } = {
		turnId: "trn_1",
		acceptedStatus: "running",
		seq: 1,
	};
	modelsCalls = 0;

	constructor(sessions: Session[]) {
		this.sessions = sessions;
	}
	async getHealth(): Promise<HealthResponse> {
		return { status: "ok", protocolVersion: 2, instanceId: "inst-1", pid: 1, uptimeMs: 1, activeSessions: 0, pendingApprovals: 0 };
	}
	async getConfig() { return makeConfig(); }
	async getSessions() { return [...this.sessions]; }
	async getProjects() { return [...this.projects]; }
	async getApprovals() { return { approvals: [] as Approval[], pendingCount: 0, rev: 0 }; }
	async createSession() { return this.sessions[0] ?? makeSession(); }
	async createProject() { return makeProject(); }
	async getFiles() {
		return { root: { kind: "project", label: "main", path: "/tmp/project" }, path: "", entries: [], truncated: false };
	}
	async getFilesContent(input: { path: string }) {
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async getSessionRoot() {
		return { root: { kind: "project", path: "/tmp/project", label: "main" } };
	}
	async getModels() {
		this.modelsCalls += 1;
		return { models: [...this.models] };
	}
	async handoffSession(id: string, input: { requestId: string }) {
		this.handoffCalls.push({ id, requestId: input.requestId });
		return { turnId: "trn_handoff" };
	}
	async updateSession(id: string, input: Record<string, unknown>) {
		this.updateCalls.push({ id, input });
		if (this.updateError !== null) throw this.updateError;
		const existing = this.sessions.find((session) => session.id === id) ?? makeSession({ id });
		const updated = { ...existing, ...input } as Session;
		this.sessions = this.sessions.map((session) => (session.id === id ? updated : session));
		return updated;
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
	async sendMessage(id: string, input: { requestId: string; content: string; mode?: "send" | "steer"; turnId?: string }) {
		this.sent.push({ id, content: input.content, mode: input.mode, turnId: input.turnId });
		if (this.sendError !== null) throw this.sendError;
		return {
			requestId: input.requestId,
			execKey: "exec",
			turnId: this.nextSendReceipt.turnId,
			seq: this.nextSendReceipt.seq,
			acceptedStatus: this.nextSendReceipt.acceptedStatus,
			currentStatus: this.nextSendReceipt.acceptedStatus === "queued" ? ("queued" as const) : ("running" as const),
			error: null,
		};
	}
	async abortSession() {}
	async closeSession() { return this.sessions[0] ?? makeSession(); }
	async forkSession() { return this.sessions[0] ?? makeSession(); }
	async updateTheme() {}
	openSessionEvents(sessionId: string, _after: number | null, onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		this.sessionHandlers.push({ id: sessionId, onEvent });
		const resync = this.resyncBySession.get(sessionId);
		if (resync !== undefined) {
			queueMicrotask(() => {
				if (!signal.aborted) onEvent({ event: "resync", data: resync, rawData: JSON.stringify(resync) });
			});
		}
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openApprovalEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openDaemonEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal) {
		return new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	emitSession(sessionId: string, event: string, data: unknown, replay = false): void {
		for (const handler of this.sessionHandlers) {
			if (handler.id !== sessionId) continue;
			handler.onEvent({
				event,
				data,
				rawData: JSON.stringify(data),
				...(replay ? { replay: true } : {}),
			});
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

describe("S8 Smart Zone, handoff and model picker", () => {
	test("renders smart/warm/dumb context zones, null icon, handoff button and persisted collapse", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s8-state-"));
		const statePath = join(dir, "tui-state.json");
		const client = new HandoffFakeClient([
			makeSession({
				context: { tokens: 78000, window: 200000, percent: 39, zone: "smart" },
			}),
		]);
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={statePath} onQuit={() => {}} />,
			opts,
		);
		try {
			const smart = await waitFrame(setup, (text) => text.includes("🧠 smart 61% left"));
			expect(smart).not.toContain("↻ [H] Handoff");
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("z"));
			const collapsed = await waitFrame(setup, (text) => !text.includes("🧠 smart 61% left"));
			expect(collapsed).toContain("🧠");
			await waitFrame(setup, () => {
				try {
					return readFileSync(statePath, "utf8").includes('"smartZoneCollapsed":true');
				} catch {
					return false;
				}
			});
			// Warm and dumb show the handoff affordance with the zone colour/label.
			const warmSession = makeSession({
				context: { tokens: 116000, window: 200000, percent: 58, zone: "warm" },
			});
			client.sessions = [warmSession];
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("z"));
			await waitFrame(setup, (text) => text.includes("🧠 smart 61% left"));
			await actNow(() =>
				client.emitSession("ses_1", "resync", {
					headSeq: 0,
					rev: 2,
					session: warmSession,
					turns: [],
					toolStates: [],
					fragment: null,
					entries: [],
				}),
			);
			const warm = await waitFrame(setup, (text) => text.includes("⚠️ warm 42% left"));
			expect(warm).toContain("↻ [H] Handoff");
			const dumbSession = makeSession({
				context: { tokens: 164000, window: 200000, percent: 82, zone: "dumb" },
			});
			await actNow(() =>
				client.emitSession("ses_1", "resync", {
					headSeq: 0,
					rev: 3,
					session: dumbSession,
					turns: [],
					toolStates: [],
					fragment: null,
					entries: [],
				}),
			);
			const dumb = await waitFrame(setup, (text) => text.includes("🧟 dumb 18% left"));
			expect(dumb).toContain("↻ [H] Handoff");
		} finally {
			await setup.dispose();
		}
		const nullClient = new HandoffFakeClient([makeSession({ context: null })]);
		const nullSetup = await testRender(
			<TuiApp client={nullClient} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			const frame = await waitFrame(nullSetup, (text) => text.includes("🧠 —"));
			expect(frame).toContain("🧠 —");
		} finally {
			await nullSetup.dispose();
		}
	});

	test("handoff posts requestId, switches only on a live handoff_to and prefills summary plus draft", async () => {
		const source = makeSession({ id: "ses_src", title: "Sessão A" });
		const client = new HandoffFakeClient([source]);
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(async () => {
				await setup.mockInput.typeText("rascunho pendente");
			});
			await waitFrame(setup, (text) => text.includes("rascunho pendente"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey("h", { shift: true }));
			await waitFrame(setup, () => client.handoffCalls.length === 1);
			const requestId = client.handoffCalls[0]?.requestId ?? "";
			expect(client.handoffCalls[0]?.id).toBe("ses_src");
			expect(requestId.length).toBeGreaterThan(4);
			const created = makeSession({ id: "ses_new", title: "Nova sessão" });
			client.sessions = [source, created];
			const summaryEntry = {
				seq: 1,
				turnId: null,
				role: "system" as const,
				kind: "notice" as const,
				partial: false,
				payload: {
					code: "handoff_summary",
					text: "resumo limpo",
					fromSessionId: "ses_src",
					summary: "resumo limpo",
				},
				createdAt: "2026-12-30T10:00:00.000Z",
			};
			client.resyncBySession.set("ses_new", {
				headSeq: 1,
				rev: 1,
				session: created,
				turns: [],
				toolStates: [],
				fragment: null,
				entries: [summaryEntry],
			});
			await actNow(() =>
				client.emitSession("ses_src", "entry", {
					seq: 7,
					turnId: null,
					role: "system",
					kind: "notice",
					partial: false,
					payload: { code: "handoff_to", text: "→", sessionId: "ses_new", requestId },
					createdAt: "2026-12-30T10:00:00.000Z",
				}),
			);
			const frame = await waitFrame(
				setup,
				(text) =>
					text.includes("Contexto da sessão anterior (Sessão A):") &&
					text.includes("resumo limpo") &&
					text.includes("rascunho pendente"),
			);
			expect(frame).toContain("INSERT: digite");
			expect(client.sent.length).toBe(0);
		} finally {
			await setup.dispose();
		}
	});

	test("replayed/resynced handoff_to renders a link and never switches or touches the draft", async () => {
		const closed = makeSession({ id: "ses_src", title: "Sessão A", lastActiveAt: "2026-12-30T11:00:00.000Z" });
		const target = makeSession({ id: "ses_new", title: "Sessão Nova", lastActiveAt: "2026-12-30T09:00:00.000Z" });
		const client = new HandoffFakeClient([closed, target]);
		client.resyncBySession.set("ses_src", {
			headSeq: 3,
			rev: 3,
			session: closed,
			turns: [],
			toolStates: [],
			fragment: null,
			entries: [
				{
					seq: 1,
					turnId: null,
					role: "system",
					kind: "notice",
					partial: false,
					payload: { code: "handoff_to", text: "→", sessionId: "ses_new", requestId: "req-other" },
					createdAt: "2026-12-30T10:00:00.000Z",
				},
			],
		});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("→ sessão Sessão Nova"));
			// A replayed entry frame never switches either.
			await actNow(() =>
				client.emitSession(
					"ses_src",
					"entry",
					{
						seq: 2,
						turnId: null,
						role: "system",
						kind: "notice",
						partial: false,
						payload: { code: "handoff_to", text: "→", sessionId: "ses_new", requestId: "req-other" },
						createdAt: "2026-12-30T10:00:01.000Z",
					},
					true,
				),
			);
			await actNow(async () => {
				await setup.mockInput.typeText("meu rascunho");
			});
			await waitFrame(setup, (text) => text.includes("meu rascunho"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressEnter());
			const opened = await waitFrame(setup, (text) => text.includes("CHAT · aurora / Sessão Nova"));
			expect(opened).toContain("meu rascunho");
		} finally {
			await setup.dispose();
		}
	});

	test("model picker lists models available-first, shows controls and patches the session", async () => {
		const client = new HandoffFakeClient([makeSession()]);
		client.updateError = new ApiRequestError(422, "auto_mode_unavailable", "no project", {});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressKey("m", { ctrl: true }));
			const frame = await waitFrame(
				setup,
				(text) =>
					text.includes("⚡ Modelo, Thinking & Modo (Ctrl+M)") &&
					text.includes("opencode-go/deepseek-v4.1-flash (opencode-go)"),
			);
			expect(frame).toContain("faux/second (faux)");
			expect(frame.indexOf("opencode-go/deepseek-v4.1-flash (opencode-go)")).toBeLessThan(
				frame.indexOf("faux/second (faux)"),
			);
			expect(frame).toContain("Thinking:");
			expect(frame).toContain("[high]");
			expect(frame).toContain("Edits: [ask] / auto-edits");
			expect(frame).toContain("shell: sempre once por chamada");
			// Tab toggles to auto-edits, Enter surfaces the 422 inline.
			await actNow(() => setup.mockInput.pressKey("tab"));
			await actNow(() => setup.mockInput.pressEnter());
			await waitFrame(setup, (text) => text.includes("auto_mode_unavailable"));
			await actNow(() => setup.mockInput.pressKey("tab"));
			client.updateError = null;
			await actNow(() => setup.mockInput.pressEnter());
			const after = await waitFrame(setup, (text) =>
				text.includes("ask · opencode-go/deepseek-v4.1-flash · high"),
			);
			expect(after).not.toContain("⚡ Modelo, Thinking & Modo (Ctrl+M)");
			expect(client.updateCalls.at(-1)?.input).toEqual({
				modelRef: "opencode-go/deepseek-v4.1-flash",
				thinkingLevel: "high",
				permissionMode: "ask",
			});
		} finally {
			await setup.dispose();
		}
	});

	test("queued sends show fila and alt+s steers the running turn with turn_not_running feedback", async () => {
		const client = new HandoffFakeClient([
			makeSession({ activeTurnId: "trn_run", agentState: "working" }),
		]);
		client.nextSendReceipt = { turnId: "trn_queued", acceptedStatus: "queued", seq: 2 };
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(async () => {
				await setup.mockInput.typeText("mensagem na fila");
			});
			await waitFrame(setup, (text) => text.includes("mensagem na fila"));
			await actNow(() => setup.mockInput.pressEnter());
			const queued = await waitFrame(setup, (text) => text.includes("fila: 1"));
			expect(queued).toContain("fila: 1");
			expect(client.sent[0]).toMatchObject({ content: "mensagem na fila", mode: undefined });
			// Steer with alt+s targets the running turn.
			await actNow(async () => {
				await setup.mockInput.typeText("direciona");
			});
			await waitFrame(setup, (text) => text.includes("direciona"));
			await actNow(() => setup.mockInput.pressKey("s", { meta: true }));
			await waitFrame(setup, () => client.sent.length === 2);
			expect(client.sent[1]).toMatchObject({
				content: "direciona",
				mode: "steer",
				turnId: "trn_run",
			});
			// A 409 turn_not_running shows the typed message and keeps the draft.
			client.sendError = new ApiRequestError(409, "turn_not_running", "not running", {});
			await actNow(async () => {
				await setup.mockInput.typeText("outra");
			});
			await waitFrame(setup, (text) => text.includes("outra"));
			await actNow(() => setup.mockInput.pressKey("s", { meta: true }));
			const failed = await waitFrame(setup, (text) =>
				text.includes("nada em execução para direcionar"),
			);
			expect(failed).toContain("outra");
		} finally {
			await setup.dispose();
		}
	});
});
