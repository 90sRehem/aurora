import { describe, expect, test } from "bun:test";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	readUiState,
	writeUiState,
	type AuroraClient,
	type CreateSessionInput,
	type FileContentResponse,
	type FilesResponse,
	type SseEvent,
	type UpdateSessionInput,
} from "../src/shared/index";

const palette: ThemePalette = {
	bg: "#1e1e2e",
	bgAlt: "#181825",
	surface: "#313244",
	surfaceAlt: "#45475a",
	border: "#6c7086",
	borderMuted: "#585b70",
	fg: "#cdd6f4",
	fgMuted: "#a6adc8",
	fgDim: "#7f849c",
	accent: "#89b4fa",
	selectionBg: "#45475a",
	selectionFg: "#cdd6f4",
	success: "#a6e3a1",
	warning: "#f9e2af",
	error: "#f38ba8",
	info: "#89dceb",
	diffAdded: "#a6e3a1",
	diffRemoved: "#f38ba8",
};

function makeConfig(overrides: Partial<ConfigView> = {}): ConfigView {
	const base: ConfigView = {
		revision: 1,
		theme: {
			activeTheme: "catppuccin-mocha",
			name: "catppuccin-mocha",
			source: "preset",
			mode: "dark",
			palette,
			backgroundMode: "theme",
			error: null,
		},
		background: {
			mode: "theme",
			resolved: palette.bg,
			surfaces: {
				sidebar: {
					left: { background: "", visible: true, width: 26 },
					right: { background: "", visible: true, width: 42 },
				},
				center: { background: "" },
				status_bar: { background: "" },
			},
		},
		keymap: {},
		workspace: { projectsRoot: "~/Projects" },
		ui: { leaderUi: "both", terminalTimeoutSeconds: 600 },
		overrideActive: false,
		errors: [],
	};
	return { ...base, ...overrides };
}

function makeProject(overrides: Partial<Project> = {}): Project {
	return {
		id: "prj_1",
		name: "aurora",
		rootPath: "/tmp/project",
		defaultBranch: "main",
		approvalPolicy: "ask",
		status: "active",
		createdAt: "2026-12-30T09:00:00.000Z",
		...overrides,
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: "ses_1",
		projectId: "prj_1",
		cwd: "/tmp/project",
		title: "TuiShell + nvim",
		modelRef: "opencode-go/deepseek-v4.1-flash",
		thinkingLevel: "high",
		permissionMode: "ask",
		status: "open",
		executorState: "ready",
		forkedFromSessionId: null,
		forkedAtSeq: null,
		headSeq: 0,
		activeTurnId: null,
		lastActiveAt: "2026-12-30T10:00:00.000Z",
		createdAt: "2026-12-30T09:00:00.000Z",
		closedAt: null,
		settled: false,
		agentState: "idle",
		context: null,
		worktree: null,
		...overrides,
	};
}

class S3FakeClient implements AuroraClient {
	config: ConfigView;
	sessions: Session[];
	projects: Project[];
	approvals: Approval[] = [];
	health: HealthResponse = {
		status: "ok",
		protocolVersion: 2,
		instanceId: "inst-1",
		pid: 1,
		uptimeMs: 1,
		activeSessions: 0,
		pendingApprovals: 0,
	};
	created: CreateSessionInput[] = [];
	createdProjects: Array<{ name: string; rootPath: string }> = [];
	themes: Array<{ theme: string; backgroundMode: string }> = [];
	getFilesCalls: Array<{ scope: string; id?: string; path?: string }> = [];
	createSessionError: Error | null = null;
	createProjectError: Error | null = null;
	filesEntries: FilesResponse["entries"] = [];
	skillContent = new Map<string, string>();
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	daemonHandlers: Array<(event: SseEvent) => void> = [];

	constructor() {
		this.config = makeConfig();
		this.sessions = [makeSession()];
		this.projects = [makeProject()];
	}
	async getHealth(): Promise<HealthResponse> {
		return { ...this.health };
	}
	async getConfig(): Promise<ConfigView> {
		return this.config;
	}
	async getSessions(): Promise<readonly Session[]> {
		return [...this.sessions];
	}
	async getProjects(): Promise<readonly Project[]> {
		return [...this.projects];
	}
	async getApprovals() {
		return { approvals: [...this.approvals], pendingCount: this.approvals.length, rev: 0 };
	}
	async createSession(input: CreateSessionInput): Promise<Session> {
		this.created.push(input);
		if (this.createSessionError !== null) throw this.createSessionError;
		const created = makeSession({
			id: `ses_new_${this.sessions.length + 1}`,
			projectId: input.projectId ?? null,
			cwd: input.cwd ?? "/tmp/work",
			title: input.title ?? "",
		});
		this.sessions = [...this.sessions, created];
		return created;
	}
	async createProject(input: { name: string; rootPath: string }): Promise<Project> {
		this.createdProjects.push(input);
		if (this.createProjectError !== null) throw this.createProjectError;
		const project = makeProject({
			id: `prj_${this.projects.length + 1}`,
			name: input.name,
			rootPath: input.rootPath,
		});
		this.projects = [...this.projects, project];
		return project;
	}
	async getFiles(input: { scope: "projects_root" | "project" | "session"; id?: string; path?: string }): Promise<FilesResponse> {
		this.getFilesCalls.push(input);
		return {
			root: {
				kind: input.scope,
				label: "main",
				path: input.scope === "projects_root" ? "/home/tester/Projects" : "/tmp/project",
			},
			path: input.path ?? "",
			entries: input.path === ".agents/skills" ? this.filesEntries : [],
			truncated: false,
		};
	}
	async getFilesContent(input: { scope: "projects_root" | "project" | "session"; id?: string; path: string }): Promise<FileContentResponse> {
		const text = this.skillContent.get(input.path) ?? "";
		return { path: input.path, size: text.length, binary: false, contentOmitted: null, truncated: false, text };
	}
	async getSessionRoot() {
		return { root: { kind: "project", path: "/tmp/project", label: "main" } };
	}
	async updateSession(id: string, input: UpdateSessionInput): Promise<Session> {
		const found = this.sessions.find((session) => session.id === id) ?? makeSession({ id });
		return { ...found, ...input };
	}
	async resolveApproval(id: string): Promise<Approval> {
		const found = this.approvals.find((approval) => approval.id === id) ?? this.makeApprovalStub(id);
		return { ...found, status: "approved" };
	}
	private makeApprovalStub(id: string): Approval {
		return {
			id, kind: "tool_permission", sourceType: "session", sourceId: "ses_1", sourceTurnId: null,
			title: "read", prompt: "Allow?", options: null, preview: "", inspectable: true, isolation: "none",
			status: "pending", resolutionAction: null, resolutionNote: null, resolvedAt: null,
			createdAt: "2026-12-30T10:00:00.000Z", rev: 1, allowedScopes: ["once"], root: { kind: "project", path: "/tmp/project" }, digest: "d",
		};
	}
	async sendMessage(id: string, input: { requestId: string; content: string }) {
		this.sent.push({ id, content: input.content });
		return {
			requestId: input.requestId,
			execKey: "e",
			turnId: "trn_1",
			seq: 1,
			acceptedStatus: "running" as const,
			currentStatus: "running" as const,
			error: null,
		};
	}
	sent: Array<{ id: string; content: string }> = [];
	async abortSession() {}
	async closeSession(id: string): Promise<Session> {
		return this.sessions.find((session) => session.id === id) ?? makeSession();
	}
	async forkSession(id: string): Promise<Session> {
		return this.sessions.find((session) => session.id === id) ?? makeSession();
	}
	async updateTheme(input: { theme: string; backgroundMode: string }): Promise<void> {
		this.themes.push(input);
	}
	openSessionEvents(sessionId: string, _after: number | null, onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.sessionHandlers.push({ id: sessionId, onEvent });
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openApprovalEvents(_onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	openDaemonEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.daemonHandlers.push(onEvent);
		return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
	}
	emitSession(sessionId: string, event: string, data: unknown): void {
		for (const handler of this.sessionHandlers) {
			if (handler.id === sessionId) handler.onEvent({ event, data, rawData: "{}" });
		}
	}
	emitDaemon(event: string, data: unknown): void {
		for (const handler of this.daemonHandlers) handler({ event, data, rawData: "{}" });
	}
}

const opts = { width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true } as const;

async function actNow(fn: () => void | Promise<void>): Promise<void> {
	await act(async () => {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, 5));
	});
}

async function pressKeys(
	setup: Awaited<ReturnType<typeof testRender>>,
	keys: string[],
): Promise<void> {
	for (const key of keys) {
		if (key === "enter") {
			await actNow(() => setup.mockInput.pressEnter());
		} else if (key === "escape") {
			await actNow(() => setup.mockInput.pressEscape());
		} else {
			await actNow(() => setup.mockInput.pressKey(key));
		}
	}
}

function hexOf(rgba: { toInts(): [number, number, number, number] }): string {
	const [r, g, b] = rgba.toInts();
	return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

function spanFor(setup: Awaited<ReturnType<typeof testRender>>, needle: string) {
	const captured = setup.captureSpans();
	for (const line of captured.lines) {
		for (const span of line.spans) {
			if (span.text.includes(needle)) return span;
		}
	}
	return null;
}

async function waitRealFrame(
	setup: Awaited<ReturnType<typeof testRender>>,
	predicate: (frame: string) => boolean,
	timeoutMs = 2500,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let frame = "";
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 20));
		await setup.renderOnce();
		frame = setup.captureCharFrame();
		if (predicate(frame)) return frame;
	}
	throw new Error(`timed out; last=${frame.slice(0, 400)}`);
}

describe("S3 layout, focus and keyboard", () => {
	test("one focused pane paints accent/info headers and everyone else borderMuted", async () => {
		const client = new S3FakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("CHAT · aurora / TuiShell + nvim"));
			expect(hexOf(spanFor(setup, "CHAT ·")!.fg)).toBe(palette.info);
			expect(hexOf(spanFor(setup, "Sessions")!.fg)).toBe(palette.borderMuted);
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			expect(hexOf(spanFor(setup, "CHAT ·")!.fg)).toBe(palette.accent);
			await pressKeys(setup, [" ", "s"]);
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await setup.renderOnce();
			expect(hexOf(spanFor(setup, "Sessions")!.fg)).toBe(palette.accent);
			expect(hexOf(spanFor(setup, "CHAT ·")!.fg)).toBe(palette.borderMuted);
		} finally {
			await setup.dispose();
		}
	});

	test("breakpoints: laptop rail + right drawer and half-screen compact with drawers", async () => {
		const client = new S3FakeClient();
		const laptop = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 106, height: 34, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			const frame = await laptop.waitForFrame((text) => text.includes("CHAT · aurora"));
			expect(frame).toContain("💬");
			expect(frame).toContain("📁");
			expect(frame).toContain("▤");
			expect(frame).not.toContain("▾ 💬 Sessions");
			expect(frame).not.toContain("Needs You 0");
			await actNow(() => laptop.mockInput.pressEscape());
			await pressKeys(laptop, [" ", "l"]);
			const drawer = await laptop.waitForFrame((text) => text.includes("Needs You 0"));
			expect(drawer).toContain("Limits");
			expect(drawer).toContain("NORMAL");
			await actNow(() => laptop.mockInput.pressEscape());
			await laptop.waitForFrame((text) => !text.includes("Needs You 0"));
		} finally {
			await laptop.dispose();
		}
		const half = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 78, height: 30, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			const frame = await half.waitForFrame((text) => text.includes("CHAT · aurora"));
			expect(frame).not.toContain("▾ 💬 Sessions");
			expect(frame).not.toContain("INSERT: digite");
			expect(frame).toContain("● daemon v2");
			await actNow(() => half.mockInput.pressEscape());
			await pressKeys(half, [" ", "["]);
			const drawer = await half.waitForFrame((text) => text.includes("💬 Sessions"));
			expect(drawer).toContain("Projects");
			await actNow(() => half.mockInput.pressEscape());
			await half.waitForFrame((text) => !text.includes("💬 Sessions"));
		} finally {
			await half.dispose();
		}
	});

	test("INSERT allow-list passes printable keys and dispatches only allowed actions", async () => {
		const client = new S3FakeClient();
		client.config = makeConfig({
			keymap: {
				global: { command_bar: ["ctrl+k"] },
			},
		});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(async () => {
				await setup.mockInput.typeText("q < >");
			});
			await setup.waitForFrame((text) => text.includes("q < >"));
			// shift+enter and alt+enter insert newlines; enter sends once.
			await actNow(async () => {
				setup.mockInput.pressEnter({ shift: true });
				setup.mockInput.pressEnter({ meta: true });
				await setup.mockInput.typeText("fim");
				setup.mockInput.pressEnter();
			});
			await setup.waitFor(() => client.sent.length === 1);
			expect(client.sent[0]?.content).toBe("q < >\n\nfim");
			await setup.waitFor(() => client.sessionHandlers.length >= 1);
			// Command bar override works from INSERT.
			await actNow(() => setup.mockInput.pressKey("k", { ctrl: true }));
			await setup.waitForFrame((text) => text.includes("Ctrl+P") && text.includes("Esc fechar · Tab escopo"));
		} finally {
			await setup.dispose();
		}
	});

	test("leader UI shows hints and which-key, omits unbound actions and leaves outside rows untouched", async () => {
		const client = new S3FakeClient();
		client.config = makeConfig({
			keymap: { leader: { focus_files: [] } },
		});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			const before = setup.captureCharFrame().split("\n");
			await actNow(() => setup.mockInput.pressKey(" "));
			const leader = await setup.waitForFrame((text) => text.includes("⎵ LEADER (flutuante)"));
			expect(leader).toContain("Sessions");
			expect(leader).toContain("Projects");
			expect(leader).toContain("Board (Todos)");
			expect(leader).toContain("Focar Chat");
			expect(leader).toContain("Focar Editor");
			expect(leader).toContain("Trocar Modelo / Modo");
			expect(leader).toContain("Terminal da Worktree");
			expect(leader).toContain("Próx. sessão pendente (]a)");
			expect(leader).toContain("Handoff (nova sessão limpa)");
			expect(leader).toContain("Colapsar/Expandir 🧠");
			expect(leader).not.toContain("f  Files");
			const after = leader.split("\n");
			expect(after[0]).toBe(before[0]);
			expect(after[after.length - 1]).toBe(before[before.length - 1]);
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => !text.includes("⎵ LEADER (flutuante)"));

			// which-key mode only shows the floating map; hints-only omits it.
			await actNow(() =>
				client.emitDaemon("config", makeConfig({ revision: 2, ui: { leaderUi: "which-key", terminalTimeoutSeconds: 600 } })),
			);
			await actNow(() => setup.mockInput.pressKey(" "));
			const whichOnly = await setup.waitForFrame((text) => text.includes("⎵ LEADER (flutuante)"));
			expect(whichOnly).not.toContain("[s] Sessions");
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => !text.includes("⎵ LEADER (flutuante)"));
			await actNow(() =>
				client.emitDaemon("config", makeConfig({ revision: 3, ui: { leaderUi: "hints", terminalTimeoutSeconds: 600 } })),
			);
			await actNow(() => setup.mockInput.pressKey(" "));
			const hintsOnly = await setup.waitForFrame((text) => text.includes("[s] Sessions"));
			expect(hintsOnly).not.toContain("⎵ LEADER (flutuante)");
			await actNow(() => setup.mockInput.pressKey("escape"));
		} finally {
			await setup.dispose();
		}
	});

	test("sidebar width keys clamp to 18..42 and 28..60 and keep Center >= 40", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s3-state-"));
		const statePath = join(dir, "tui-state.json");
		writeUiState(statePath, { ...readUiState(statePath), left: { ...readUiState(statePath).left, width: 42 }, right: { ...readUiState(statePath).right, width: 42 } });
		const client = new S3FakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={statePath} onQuit={() => {}} />,
			{ width: 130, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitForFrame((text) => text.includes("CHAT · aurora"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "l"]);
			for (let index = 0; index < 10; index += 1) {
				await actNow(() => setup.mockInput.pressKey(">"));
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
			const stored = readUiState(statePath);
			expect(stored.right.width).toBe(48);
		} finally {
			await setup.dispose();
		}
	});

	test("command palette scopes, ranking, theme update, skills and escape/tab/arrow keys", async () => {
		const client = new S3FakeClient();
		client.filesEntries = [
			{ name: "aurora-nvim", kind: "dir", size: 0, git: null, sensitive: false },
		];
		client.skillContent.set(".agents/skills/aurora-nvim/SKILL.md", "---\nname: aurora-nvim\n---\n");
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressKey("p", { ctrl: true }));
			const paletteFrame = await setup.waitForFrame((text) =>
				text.includes("Ctrl+P") && text.includes("Esc fechar · Tab escopo"),
			);
			for (const label of ["Tudo", "Sessões", "Projetos", "Board", "Arquivos", "Ações", "Skills", "Temas"]) {
				expect(paletteFrame).toContain(label);
			}
			// Tab to Ações (5) and query brd.
			for (let index = 0; index < 5; index += 1) {
				await actNow(() => setup.mockInput.pressTab());
			}
			await actNow(async () => {
				await setup.mockInput.typeText("brd");
			});
			const ranked = await setup.waitForFrame((text) => text.includes("› brd"));
			const boardIndex = ranked.indexOf("Abrir Board Unificado (Todos os projetos)");
			const diffIndex = ranked.indexOf("Abrir Diff na direita");
			expect(boardIndex).toBeGreaterThan(-1);
			expect(diffIndex).toBeGreaterThan(boardIndex);
			await actNow(() => setup.mockInput.pressEnter());
			const board = await setup.waitForFrame((text) =>
				text.includes("Board do FactoryRun - disponível no slice FactoryRun"),
			);
			expect(board).toContain("▤ Board");
			expect(board).toContain("Todos os projetos");
			expect(board).toContain("⌂ ~/Projects");

			// Open palette, cycle to Temas, choose kanagawa-wave; repaint from config event only.
			await actNow(() => setup.mockInput.pressKey("p", { ctrl: true }));
			await setup.waitForFrame((text) => text.includes("Esc fechar · Tab escopo"));
			for (let index = 0; index < 7; index += 1) {
				await actNow(() => setup.mockInput.pressTab());
			}
			await actNow(() => setup.mockInput.pressArrow("down"));
			await actNow(() => setup.mockInput.pressArrow("down"));
			await actNow(() => setup.mockInput.pressEnter());
			await setup.waitFor(() => client.themes.length === 1);
			expect(client.themes[0]).toEqual({ theme: "kanagawa-wave", backgroundMode: "theme" });
			const beforeEvent = setup.captureCharFrame();
			expect(beforeEvent).toContain("◈ catppuccin-mocha:catppuccin-mocha");
			await actNow(() =>
				client.emitDaemon(
					"config",
					makeConfig({
						revision: 4,
						theme: {
							activeTheme: "kanagawa-wave",
							name: "kanagawa-wave",
							source: "preset",
							mode: "dark",
							palette,
							backgroundMode: "theme",
							error: null,
						},
					}),
				),
			);
			await setup.waitForFrame((text) => text.includes("◈ kanagawa-wave:kanagawa-wave"));

			// Skills scope lists names and opens preview.
			await actNow(() => setup.mockInput.pressKey("p", { ctrl: true }));
			await setup.waitForFrame((text) => text.includes("Esc fechar · Tab escopo"));
			for (let index = 0; index < 6; index += 1) {
				await actNow(() => setup.mockInput.pressTab());
			}
			const skillsFrame = await waitRealFrame(setup, (text) => text.includes("aurora-nvim"));
			expect(skillsFrame).toContain("Skills");
			await actNow(() => setup.mockInput.pressEnter());
			const editor = await waitRealFrame(setup, (text) =>
				text.includes("somente leitura"),
			);
			expect(editor).toContain("3 Editor");
			expect(editor).toContain("name: aurora-nvim");
		} finally {
			await setup.dispose();
		}
	});

	test("new session and register project forms submit and keep inline errors", async () => {
		const client = new S3FakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/my-project" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "s", "n"]);
			const form = await setup.waitForFrame((text) => text.includes("Nova sessão"));
			expect(form).toContain("Projeto: aurora");
			expect(form).toContain("Título:");
			expect(form).toContain("Worktree isolada (fob)? [y/N]");
			await actNow(async () => {
				await setup.mockInput.typeText("Minha sessão");
			});
			await actNow(() => setup.mockInput.pressEnter());
			await setup.waitFor(() => client.created.length === 1);
			expect(client.created[0]).toEqual({ projectId: "prj_1", title: "Minha sessão" });
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));

			// Error keeps the form with code and diagnostic.
			client.createSessionError = new ApiRequestError(502, "worktree_acquire_failed", "failed", {
				detail: "pool_exhausted",
				diagnostic: "pool at capacity",
			});
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "s", "n"]);
			await setup.waitForFrame((text) => text.includes("Nova sessão"));
			await actNow(() => setup.mockInput.pressEnter());
			const errorFrame = await setup.waitForFrame((text) =>
				text.includes("worktree_acquire_failed") && text.includes("pool at capacity"),
			);
			expect(errorFrame).toContain("Nova sessão");
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => !text.includes("Nova sessão"));

			// Register project form.
			await pressKeys(setup, [" ", "p", "a"]);
			const projectForm = await setup.waitForFrame((text) => text.includes("Registrar projeto"));
			expect(projectForm).toContain("rootPath: /tmp/my-project");
			expect(projectForm).toContain("name: my-project");
			await actNow(() => setup.mockInput.pressEnter());
			await setup.waitFor(() => client.createdProjects.length === 1);
			expect(client.createdProjects[0]).toEqual({ rootPath: "/tmp/my-project", name: "my-project" });
			await setup.waitForFrame((text) => text.includes("my-project"));

			client.createProjectError = new ApiRequestError(400, "invalid_project_path", "bad path", {});
			await pressKeys(setup, [" ", "p", "a"]);
			await setup.waitForFrame((text) => text.includes("Registrar projeto"));
			await actNow(() => setup.mockInput.pressEnter());
			await setup.waitForFrame((text) =>
				text.includes("caminho não é a raiz de um repositório git"),
			);
		} finally {
			await setup.dispose();
		}
	});

	test("cards collapse, Board filter cycles, session returns without reload, Limits has worktree counts", async () => {
		const client = new S3FakeClient();
		const activeWorktree = {
			provider: "fob" as const,
			path: "/tmp/wt",
			label: "fob#2",
			state: "leased" as const,
			reason: null,
		};
		client.sessions = [makeSession({ worktree: activeWorktree })];
		client.projects = [makeProject(), makeProject({ id: "prj_2", name: "cogna" })];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("Sessions 1"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "s", "enter"]);
			await setup.waitForFrame((text) => text.includes("▸ 💬 Sessions 1"));
			await pressKeys(setup, [" ", "p", "enter"]);
			await setup.waitForFrame((text) => text.includes("▸ 📁 Projects 2"));

			// Load transcript entries for active session, open Board, then return to same session via palette.
			await setup.waitFor(() => client.sessionHandlers.length > 0);
			await actNow(() =>
				client.emitSession("ses_1", "resync", {
					headSeq: 1,
					rev: 1,
					session: makeSession({ worktree: activeWorktree }),
					turns: [],
					toolStates: [],
					fragment: null,
					entries: [
						{
							seq: 1,
							turnId: null,
							role: "assistant",
							kind: "message",
							partial: false,
							payload: { text: "transcript kept" },
							createdAt: "2026-12-30T10:00:00.000Z",
						},
					],
				}),
			);
			await setup.waitForFrame((text) => text.includes("transcript kept"));
			await pressKeys(setup, [" ", "b"]);
			const board = await setup.waitForFrame((text) =>
				text.includes("Board do FactoryRun - disponível no slice FactoryRun"),
			);
			expect(board).toContain("Todos os projetos");
			expect(board).toContain("cogna");
			expect(board).toContain("⌂ ~/Projects");
			await actNow(() => setup.mockInput.pressKey("f"));
			const filtered = await setup.waitForFrame((text) => text.includes("[aurora]"));
			expect(filtered).toContain("[aurora]");

			await actNow(() => setup.mockInput.pressKey("p", { ctrl: true }));
			await setup.waitForFrame((text) => text.includes("Esc fechar · Tab escopo"));
			await actNow(() => setup.mockInput.pressEnter());
			const returned = await setup.waitForFrame((text) => text.includes("transcript kept"));
			expect(returned).toContain("CHAT · aurora / TuiShell + nvim");

			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			const filesCallsBefore = client.getFilesCalls.length;
			await pressKeys(setup, [" ", "l"]);
			const limits = await setup.waitForFrame((text) => text.includes("Worktrees"));
			expect(limits).toContain("aurora: 1 ativas · 0 preservadas");
			expect(limits).toContain("cogna: 0 ativas · 0 preservadas");
			expect(limits).toContain("Cotas de provedor");
			expect(limits).toContain("QuotaAndArtifacts");
			expect(client.getFilesCalls.length).toBe(filesCallsBefore);
		} finally {
			await setup.dispose();
		}
	});
});
