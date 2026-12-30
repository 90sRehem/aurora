import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import type {
	Approval,
	ConfigView,
	MessageReceipt,
	Project,
	Session,
	ThemePalette,
} from "@aurora/contracts";
import {
	TuiApp,
	main,
	runInteractive,
	resolveDaemonCliPath,
	startShellLifecycle,
	type RendererLike,
} from "../src/app/index";
import {
	defaultUiState,
	parseUiState,
	readUiState,
	writeUiState,
	type AuroraClient,
	type CreateSessionInput,
	type SseEvent,
	type UpdateSessionInput,
} from "../src/shared/index";
import { act, type ReactElement } from "react";
import type { ensureDaemon as EnsureDaemon } from "@aurora/runner";

async function actNow(fn: () => void | Promise<void>): Promise<void> {
	await act(async () => {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, 5));
	});
}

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

function makeConfig(): ConfigView {
	return {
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

class FakeClient implements AuroraClient {
	config: ConfigView = makeConfig();
	sessions: Session[] = [makeSession()];
	projects: Project[] = [makeProject()];
	approvals: Approval[] = [];
	created: CreateSessionInput[] = [];
	sent: Array<{ id: string; content: string }> = [];
	aborts: string[] = [];
	updated: Array<{ id: string; input: UpdateSessionInput }> = [];
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	approvalHandler: ((event: SseEvent) => void) | null = null;
	daemonHandler: ((event: SseEvent) => void) | null = null;
	nextSessionId = "ses_new";
	configCalls = 0;

	async getHealth() {
		return {
			status: "ok" as const,
			protocolVersion: 2,
			instanceId: "inst-1",
			pid: 1,
			uptimeMs: 1,
			activeSessions: 0,
			pendingApprovals: 0,
		};
	}
	async getConfig(): Promise<ConfigView> {
		this.configCalls += 1;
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
		const created = makeSession({
			id: this.nextSessionId,
			projectId: null,
			cwd: input.cwd ?? "/tmp/work",
			title: "",
		});
		this.sessions = [...this.sessions, created];
		return created;
	}
	async createProject(input: { name: string; rootPath: string }): Promise<Project> {
		const project = makeProject({ id: `prj_${this.projects.length + 1}`, name: input.name, rootPath: input.rootPath });
		this.projects = [...this.projects, project];
		return project;
	}
	async getFiles(input: { scope: "projects_root" | "project" | "session"; id?: string; path?: string }) {
		return {
			root: { kind: input.scope, label: "main", path: input.scope === "projects_root" ? "/tmp" : "/tmp/project" },
			path: input.path ?? "",
			entries: [],
			truncated: false,
		};
	}
	async getFilesContent(input: { scope: "projects_root" | "project" | "session"; id?: string; path: string }) {
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async getSessionRoot() {
		return { root: { kind: "project", path: "/tmp/project", label: "main" } };
	}
	async updateSession(id: string, input: UpdateSessionInput): Promise<Session> {
		this.updated.push({ id, input });
		const found = this.sessions.find((session) => session.id === id) ?? makeSession({ id });
		return { ...found, ...input };
	}
	async resolveApproval(id: string, input: { digest: string }): Promise<Approval> {
		return { ...({ id, digest: input.digest, status: "approved" } as Approval) };
	}
	async sendMessage(id: string, input: { requestId: string; content: string; mode?: "send" | "steer"; turnId?: string }): Promise<MessageReceipt> {
		this.sent.push({ id, content: input.content });
		return {
			requestId: input.requestId,
			execKey: `exec-${input.requestId}`,
			turnId: "trn_1",
			seq: 1,
			acceptedStatus: "running",
			currentStatus: "running",
			error: null,
		};
	}
	async abortSession(id: string): Promise<void> {
		this.aborts.push(id);
	}
	async closeSession(id: string): Promise<Session> {
		return this.sessions.find((session) => session.id === id) ?? makeSession();
	}
	async forkSession(id: string): Promise<Session> {
		return this.sessions.find((session) => session.id === id) ?? makeSession();
	}
	async updateTheme(): Promise<void> {}
	openSessionEvents(
		sessionId: string,
		_after: number | null,
		onEvent: (event: SseEvent) => void,
		signal: AbortSignal,
	): Promise<void> {
		this.sessionHandlers.push({ id: sessionId, onEvent });
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
	}
	openApprovalEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.approvalHandler = onEvent;
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
	}
	openDaemonEvents(onEvent: (event: SseEvent) => void, signal: AbortSignal): Promise<void> {
		this.daemonHandler = onEvent;
		return new Promise((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			signal.addEventListener("abort", () => resolve(), { once: true });
		});
	}
	emitSession(sessionId: string, event: string, data: unknown): void {
		for (const handler of this.sessionHandlers) {
			if (handler.id === sessionId) {
				handler.onEvent({ event, data, rawData: JSON.stringify(data) });
			}
		}
	}
}

function hexOf(rgba: { toInts(): [number, number, number, number] }): string {
	const [r, g, b] = rgba.toInts();
	return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

describe("S1 shell render", () => {
	test("renders the v10 frame at 148x40 with palette-only colours", async () => {
		const client = new FakeClient();
		let quit = 0;
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {
					quit += 1;
				}}
			/>,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			const frame = await setup.waitForFrame((text) => text.includes("◆ aurora"));
			expect(frame).toContain("◧");
			expect(frame).toContain("◆ aurora");
			expect(frame).toContain("aurora · TuiShell + nvim");
			expect(frame).toContain("Ctrl+P · buscar…");
			expect(frame).not.toContain("⚡");
			expect(frame).toContain("◨");
			expect(frame).toContain("▾ 💬 Sessions 1");
			expect(frame).toContain("▾ 📁 Projects 1");
			expect(frame).toContain("▤ Board (Todos)");
			expect(frame).not.toContain("Navegação");
			expect(frame).toContain("CHAT · aurora / TuiShell + nvim");
			expect(frame).toContain("1 Chat");
			expect(frame).toContain("2 Board");
			expect(frame).toContain(">_ Term");
			expect(frame).toContain("Needs You 0");
			expect(frame).toContain("Files");
			expect(frame).toContain("Diff (0)");
			expect(frame).toContain("Limits");
			expect(frame).toContain("INSERT");
			expect(frame).toContain("⎇ aurora · main");
			expect(frame).toContain("● daemon v2");
			expect(frame).toContain("INSERT: digite · Esc NORMAL · Ctrl+M modelo · Ctrl+` term · ]a frota");
			expect(frame).toContain("◈ catppuccin-mocha:catppuccin-mocha");
			const captured = setup.captureSpans();
			const allowed = new Set<string>();
			for (const value of Object.values(palette)) {
				allowed.add(value);
			}
			for (const line of captured.lines) {
				for (const span of line.spans) {
					if (span.text.trim() === "") continue;
					expect(allowed.has(hexOf(span.fg))).toBe(true);
					expect(allowed.has(hexOf(span.bg))).toBe(true);
				}
			}
			expect(quit).toBe(0);
		} finally {
			await setup.dispose();
		}
	});

	test("renders 0 sessions directly in the chat with Empty transcript", async () => {
		const client = new FakeClient();
		client.sessions = [];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			const frame = await setup.waitForFrame((text) => text.includes("Sessions 0"));
			expect(frame).toContain("▾ 💬 Sessions 0");
			expect(frame).toContain("INSERT");
			expect(frame).toContain("CHAT · ⌂ ~/Projects / Nova sessão");
		} finally {
			await setup.dispose();
		}
	});

	test("first message creates a standalone session and streams fragments into one bubble", async () => {
		const client = new FakeClient();
		client.sessions = [];
		client.projects = [];
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitForFrame((text) => text.includes("Sessions 0"));
			await actNow(async () => {
				await setup.mockInput.typeText("olá mundo");
				setup.mockInput.pressEnter();
				await Promise.resolve();
			});
			await setup.waitFor(() => client.sent.length === 1);
			expect(client.created).toEqual([{ cwd: "/tmp/work" }]);
			expect(client.sent[0]).toEqual({ id: "ses_new", content: "olá mundo" });
			await setup.waitFor(() => client.sessionHandlers.some((h) => h.id === "ses_new"));
			await actNow(() => client.emitSession("ses_new", "fragment", { turnId: "trn_1", text: "primeiro pedaço" }));
			await setup.waitForFrame((text) => text.includes("primeiro pedaço"));
			await actNow(() => client.emitSession("ses_new", "fragment", { turnId: "trn_1", text: "resposta final" }));
			const streaming = await setup.waitForFrame((text) => text.includes("resposta final"));
			expect(streaming).not.toContain("primeiro pedaço");
			await actNow(() => client.emitSession("ses_new", "entry", {
				seq: 2,
				turnId: "trn_1",
				role: "assistant",
				kind: "message",
				partial: false,
				payload: { text: "resposta final" },
				createdAt: "2026-12-30T10:00:00.000Z",
			}));
			await actNow(() => client.emitSession("ses_new", "turn", {
				id: "trn_1",
				sessionId: "ses_new",
				status: "confirmed",
				modelRef: "opencode-go/deepseek-v4.1-flash",
				thinkingLevel: "high",
				providerCalls: 1,
				errorReason: null,
				usage: null,
				rev: 3,
				createdAt: "2026-12-30T10:00:00.000Z",
				startedAt: "2026-12-30T10:00:00.000Z",
				finishedAt: "2026-12-30T10:00:01.000Z",
			}));
			const settledFrame = await setup.waitForFrame((text) => text.includes("◆ resposta final"));
			expect(settledFrame).toContain("Sessions 1");
		} finally {
			await setup.dispose();
		}
	});

	test("q in NORMAL quits; ctrl+c aborts a running turn and never exits", async () => {
		const client = new FakeClient();
		client.sessions = [makeSession({ activeTurnId: "trn_1" })];
		let quit = 0;
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {
					quit += 1;
				}}
			/>,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressCtrlC());
			await setup.waitFor(() => client.aborts.length === 1);
			expect(client.aborts).toEqual(["ses_1"]);
			expect(quit).toBe(0);
			await actNow(() => setup.mockInput.pressKey("q"));
			await setup.waitFor(() => quit === 1);
		} finally {
			await setup.dispose();
		}
	});

	test("ctrl+c without a running turn shows the hint and stays alive", async () => {
		const client = new FakeClient();
		let quit = 0;
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => { quit += 1; }} />,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT"));
			await actNow(() => setup.mockInput.pressCtrlC());
			const frame = await setup.waitForFrame((text) => text.includes("nada em execução · q sai"));
			expect(quit).toBe(0);
			expect(frame).toContain("daemon v2");
		} finally {
			await setup.dispose();
		}
	});

	test("daemon strings are sanitized before render in the chat", async () => {
		const client = new FakeClient();
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitFor(() => client.sessionHandlers.some((h) => h.id === "ses_1"));
			await actNow(() => client.emitSession("ses_1", "resync", {
				headSeq: 1,
				rev: 1,
				session: makeSession(),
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
						payload: { text: "ok\x1b]52;c;QQ==\x07 \x1b[2Kbad\u202Eevil\x9b31m end" },
						createdAt: "2026-12-30T10:00:00.000Z",
					},
				],
			}));
			const frame = await setup.waitForFrame((text) => text.includes("ok bad evil end"));
			expect(frame).not.toContain("]52;c;QQ==");
			expect(frame).not.toContain("[2K");
			expect(frame).not.toContain("31m");
			expect(frame).not.toContain("\u202E");
			expect(frame).not.toContain("\u009b");
		} finally {
			await setup.dispose();
		}
	});
});

describe("S1 CLI and lifecycle", () => {
	test("bare aurora without a TTY exits 2 with the exact error", async () => {
		let stderr = "";
		const code = await main([], {}, {
			io: {
				stdout: { isTTY: false, write: () => true },
				stderr: { isTTY: false, write: (text: string) => { stderr += text; return true; } },
				stdin: { isTTY: false },
			},
		});
		expect(code).toBe(2);
		expect(stderr).toBe("error not_a_tty: aurora needs an interactive terminal\n");
	});

	test("subcommands pass through to the daemon CLI and return its exit code", async () => {
		const seen: string[][] = [];
		const code = await main(["daemon", "status"], {}, {
			spawnDaemonCliImpl: async (args) => {
				seen.push([...args]);
				return 7;
			},
		});
		expect(code).toBe(7);
		expect(seen).toEqual([["daemon", "status"]]);
	});

	test("runInteractive uses the pinned renderer config and daemon spawn command", async () => {
		let ensureOptions: Record<string, unknown> = {};
		let rendererConfig: Record<string, unknown> = {};
		const result = await runInteractive({}, {
			pathsImpl: () => ({
				configDir: "/tmp/config",
				dataDir: "/tmp/data",
				stateDir: "/tmp/state",
				omarchyStateDir: "/tmp/omarchy-state",
				omarchyConfigDir: "/tmp/omarchy-config",
				profileDir: "/tmp/data",
				piAuthPath: "/tmp/auth.json",
			}),
			ensureDaemonImpl: (async (options: unknown) => {
				ensureOptions = options as Record<string, unknown>;
				return {
					status: "ok" as const,
					attached: true,
					record: {
						instanceId: "inst",
						pid: 1,
						port: 1234,
						protocolVersion: 2,
						token: "tok",
						startedAt: new Date().toISOString(),
					},
				};
			}) as unknown as typeof EnsureDaemon,
			createRendererImpl: async (config) => {
				rendererConfig = config;
				return fakeRenderer();
			},
			runSessionImpl: (options) => {
				expect(options.client).toBeDefined();
				return { shutdown: async () => {}, done: Promise.resolve(0) };
			},
		});
		expect(result).toBe(0);
		expect(ensureOptions.spawnCommand).toEqual([
			process.execPath,
			resolveDaemonCliPath(),
			"daemon",
			"serve",
		]);
		expect(rendererConfig).toEqual({
			exitOnCtrlC: false,
			exitSignals: [],
			useKittyKeyboard: {},
			useMouse: false,
		});
	});

	test("protocol mismatch prints the pinned message and exits 2 before raw mode", async () => {
		let stderr = "";
		let rendererCalled = false;
		const code = await runInteractive({}, {
			io: {
				stdout: { isTTY: true, write: () => true },
				stderr: { isTTY: true, write: (text: string) => { stderr += text; return true; } },
				stdin: { isTTY: true },
			},
			pathsImpl: () => ({
				configDir: "/tmp/config",
				dataDir: "/tmp/data",
				stateDir: "/tmp/state",
				omarchyStateDir: "/tmp/omarchy-state",
				omarchyConfigDir: "/tmp/omarchy-config",
				profileDir: "/tmp/data",
				piAuthPath: "/tmp/auth.json",
			}),
			ensureDaemonImpl: (async () => ({
				status: "error" as const,
				code: "protocol_mismatch",
				exitCode: 4,
				message: "protocol_mismatch",
				clientProtocolVersion: 2,
				daemonProtocolVersion: 1,
			})) as unknown as typeof EnsureDaemon,
			createRendererImpl: async () => {
				rendererCalled = true;
				return fakeRenderer();
			},
		});
		expect(code).toBe(2);
		expect(rendererCalled).toBe(false);
		expect(stderr).toBe(
			"error protocol_mismatch: daemon 1, client 2 - pare com aurora daemon stop (recusa com turnos ativos: espere terminarem ou use --force, que os interrompe)\n",
		);
	});

	test("lifecycle destroys the renderer and awaits closed before resolving", async () => {
		let destroyed = false;
		let closedResolved = false;
		let resolveClosed: (() => void) | null = null;
		const closed = new Promise<void>((resolve) => {
			resolveClosed = resolve;
		});
		const renderer: RendererLike = {
			width: 148,
			height: 40,
			destroy() {
				destroyed = true;
				setTimeout(() => {
					closedResolved = true;
					resolveClosed?.();
				}, 5);
			},
			closed,
			async suspend() {},
			async resume() {},
		};
		let captured: ReactElement | null = null;
		const lifecycle = startShellLifecycle({
			renderer,
			client: new FakeClient(),
			initialCwd: "/tmp/work",
			statePath: null,
			installSignals: false,
			createRootImpl: () => ({
				render(node) {
					captured = node as ReactElement;
				},
				unmount() {},
			}),
		});
		await Promise.resolve();
		expect(captured).not.toBeNull();
		const props = (captured as unknown as { props: { onQuit: () => void } }).props;
		props.onQuit();
		const code = await lifecycle.done;
		expect(code).toBe(0);
		expect(destroyed).toBe(true);
		expect(closedResolved).toBe(true);
	});

	test("lifecycle installs SIGINT, SIGQUIT and unhandledRejection and runs cleanup before resolving", async () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
		const processRef = {
			on(event: string, listener: (...args: unknown[]) => void) {
				handlers.set(event, [...(handlers.get(event) ?? []), listener]);
				return processRef;
			},
			off(event: string, listener: (...args: unknown[]) => void) {
				handlers.set(
					event,
					(handlers.get(event) ?? []).filter((item) => item !== listener),
				);
				return processRef;
			},
		};
		let cleaned = 0;
		let destroyed = false;
		const lifecycle = startShellLifecycle({
			renderer: {
				width: 148,
				height: 40,
				destroy() {
					destroyed = true;
				},
				closed: Promise.resolve(),
				async suspend() {},
				async resume() {},
			},
			client: new FakeClient(),
			initialCwd: "/tmp/work",
			statePath: null,
			processRef: processRef as never,
			cleanup: () => {
				cleaned += 1;
			},
			createRootImpl: () => ({
				render() {},
				unmount() {},
			}),
		});
		await Promise.resolve();
		expect(Array.from(handlers.keys()).toSorted()).toEqual([
			"SIGHUP",
			"SIGINT",
			"SIGQUIT",
			"SIGTERM",
			"uncaughtException",
			"unhandledRejection",
		]);
		handlers.get("SIGINT")?.[0]?.("SIGINT");
		const code = await lifecycle.done;
		expect(code).toBe(1);
		expect(cleaned).toBe(1);
		expect(destroyed).toBe(true);
		expect(handlers.get("SIGINT")?.length).toBe(0);
		void lifecycle;
	});
});

function fakeRenderer(): RendererLike {
	return {
		width: 148,
		height: 40,
		destroy() {},
		closed: Promise.resolve(),
		async suspend() {},
		async resume() {},
	};
}

describe("tui-state.json", () => {
	test("parses defaults, ignores invalid content and writes 0600 atomically", async () => {
		const { mkdtempSync, statSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const dir = mkdtempSync(join(tmpdir(), "aurora-tui-state-"));
		const path = join(dir, "tui-state.json");
		expect(readUiState(path)).toEqual(defaultUiState());
		expect(parseUiState({ version: 99, nonsense: true })).toEqual(defaultUiState());
		const state = {
			...defaultUiState(),
			left: { ...defaultUiState().left, mode: "rail" as const, width: 32 },
			right: { ...defaultUiState().right, width: 48, tab: "diff" as const },
			activeSessionId: "ses_9",
		};
		writeUiState(path, state);
		const stats = statSync(path);
		expect(stats.mode & 0o077).toBe(0);
		expect(readUiState(path)).toEqual(state);
	});
});
