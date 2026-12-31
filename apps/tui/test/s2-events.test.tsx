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
import type {
	AuroraClient,
	CreateSessionInput,
	SseEvent,
	UpdateSessionInput,
} from "../src/shared/index";
import type { ReconnectTarget } from "../src/features/cockpit";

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
		...overrides,
	};
}

function hexOfRgba(rgba: { toInts(): [number, number, number, number] }): string {
	const [r, g, b] = rgba.toInts();
	return `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;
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
		id: "ses_project",
		projectId: "prj_1",
		cwd: "/tmp/project",
		title: "Shell",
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

function makeApproval(overrides: Partial<Approval> = {}): Approval {
	return {
		id: "apr_gate",
		kind: "factory_gate",
		sourceType: "factory_run",
		sourceId: "ses_gate",
		sourceTurnId: null,
		title: "Aprovar checklist",
		prompt: "Approve?",
		options: null,
		preview: "checklist",
		inspectable: true,
		isolation: "none",
		status: "pending",
		resolutionAction: null,
		resolutionNote: null,
		resolvedAt: null,
		createdAt: "2026-12-30T10:00:00.000Z",
		rev: 1,
		allowedScopes: ["once"],
		root: { kind: "project", path: "/tmp/project" },
		digest: "digest-1",
		...overrides,
	};
}

type SharedWorld = {
	config: ConfigView;
	sessions: Session[];
	projects: Project[];
	approvals: Approval[];
	health: HealthResponse;
	updated: Array<{ id: string; input: UpdateSessionInput }>;
	created: CreateSessionInput[];
	sent: Array<{ id: string; content: string }>;
	sessionsFetches: number;
	approvalsFetches: number;
	sessionStreamCalls: Array<{ id: string; after: number | null; client: string }>;
};

function makeWorld(overrides: Partial<SharedWorld> = {}): SharedWorld {
	return {
		config: makeConfig(),
		sessions: [makeSession()],
		projects: [makeProject()],
		approvals: [],
		health: {
			status: "ok",
			protocolVersion: 2,
			instanceId: "inst-1",
			pid: 1,
			uptimeMs: 1,
			activeSessions: 0,
			pendingApprovals: 0,
		},
		updated: [],
		created: [],
		sent: [],
		sessionsFetches: 0,
		approvalsFetches: 0,
		sessionStreamCalls: [],
		...overrides,
	};
}

type ClientOptions = {
	readonly name: string;
	readonly failDaemonStream?: boolean;
	readonly failDaemonAfterMs?: number;
	readonly autoSnapshot?: boolean;
};

function emitter(client: AuroraClient, handlers: {
	session: Array<{ id: string; onEvent: (event: SseEvent) => void }>;
	daemon: Array<(event: SseEvent) => void>;
}): {
	emitSession(sessionId: string, event: string, data: unknown): void;
	emitDaemon(event: string, data: unknown): void;
} {
	return {
		emitSession(sessionId, event, data) {
			for (const handler of handlers.session) {
				if (handler.id === sessionId) {
					handler.onEvent({ event, data, rawData: JSON.stringify(data) });
				}
			}
		},
		emitDaemon(event, data) {
			for (const handler of handlers.daemon) {
				handler({ event, data, rawData: JSON.stringify(data) });
			}
		},
	};
}

function createClientWithControl(
	world: SharedWorld,
	options: ClientOptions,
): { client: AuroraClient; control: ReturnType<typeof emitter> } {
	const handlers = {
		session: [] as Array<{ id: string; onEvent: (event: SseEvent) => void }>,
		daemon: [] as Array<(event: SseEvent) => void>,
	};
	const base = makeClientWithHandlers(world, options, handlers);
	return { client: base, control: emitter(base, handlers) };
}

function makeClientWithHandlers(
	world: SharedWorld,
	options: ClientOptions,
	handlers: {
		session: Array<{ id: string; onEvent: (event: SseEvent) => void }>;
		daemon: Array<(event: SseEvent) => void>;
	},
): AuroraClient {
	return {
		async getHealth() {
			return { ...world.health };
		},
		async getConfig() {
			return world.config;
		},
		async getSessions() {
			world.sessionsFetches += 1;
			return [...world.sessions];
		},
		async getProjects() {
			return [...world.projects];
		},
		async getApprovals() {
			world.approvalsFetches += 1;
			return {
				approvals: [...world.approvals],
				pendingCount: world.approvals.length,
				rev: 0,
			};
		},
		async createSession(input) {
			world.created.push(input);
			const created = makeSession({ id: "ses_created", projectId: null, cwd: input.cwd ?? "/tmp" });
			world.sessions = [...world.sessions, created];
			return created;
		},
		async createProject(input) {
			const project = makeProject({ id: `prj_${world.projects.length + 1}`, name: input.name, rootPath: input.rootPath });
			world.projects = [...world.projects, project];
			return project;
		},
		async getFiles(input) {
			return {
				root: { kind: input.scope, label: "main", path: input.scope === "projects_root" ? "/tmp" : "/tmp/project" },
				path: input.path ?? "",
				entries: [],
				truncated: false,
			};
		},
		async getFilesContent(input) {
			return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
		},
		async getSessionRoot() {
			return { root: { kind: "project", path: "/tmp/project", label: "main" } };
		},
		async updateSession(id, input) {
			world.updated.push({ id, input });
			const found = world.sessions.find((session) => session.id === id) ?? makeSession({ id });
			const updated = { ...found, ...input };
			world.sessions = world.sessions.map((session) => (session.id === id ? updated : session));
			return updated;
		},
		async resolveApproval(id) {
			return { ...makeApproval({ id, status: "approved" }) };
		},
		async sendMessage(id, input) {
			world.sent.push({ id, content: input.content });
			return {
				requestId: input.requestId,
				execKey: "e",
				turnId: "t",
				seq: 1,
				acceptedStatus: "running" as const,
				currentStatus: "running" as const,
				error: null,
			};
		},
		async abortSession() {},
		async closeSession(id) {
			return world.sessions.find((session) => session.id === id) ?? makeSession();
		},
		async forkSession(id) {
			return world.sessions.find((session) => session.id === id) ?? makeSession();
		},
		async updateTheme() {},
		openSessionEvents(sessionId, afterSeq, onEvent, signal) {
			world.sessionStreamCalls.push({ id: sessionId, after: afterSeq, client: options.name });
			handlers.session.push({ id: sessionId, onEvent });
			return new Promise((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		},
		openApprovalEvents(_onEvent, signal) {
			return new Promise((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		},
		openDaemonEvents(onEvent, signal) {
			if (options.failDaemonStream === true) {
				return Promise.reject(new Error("stream down"));
			}
			if (options.failDaemonAfterMs !== undefined) {
				return new Promise((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error("stream down")), options.failDaemonAfterMs);
					signal.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							resolve();
						},
						{ once: true },
					);
				});
			}
			handlers.daemon.push(onEvent);
			if (options.autoSnapshot === true) {
				queueMicrotask(() => {
					if (signal.aborted) return;
					onEvent({
						event: "snapshot",
						data: {
							config: world.config,
							sessions: world.sessions,
							pendingCount: world.approvals.length,
						},
						rawData: "{}",
					});
				});
			}
			return new Promise((resolve) => {
				signal.addEventListener("abort", () => resolve(), { once: true });
			});
		},
	};
}

const renderOptions = { width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true } as const;

async function actNow(fn: () => void | Promise<void>): Promise<void> {
	await act(async () => {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, 5));
	});
}

function flushMicrotasks(ms = 20): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitRealFrame(
	setup: Awaited<ReturnType<typeof testRender>>,
	predicate: (frame: string) => boolean,
	timeoutMs = 3000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	let frame = "";
	while (Date.now() < deadline) {
		await flushMicrotasks(20);
		await setup.renderOnce();
		frame = setup.captureCharFrame();
		if (predicate(frame)) return frame;
	}
	throw new Error(`timed out waiting for real frame; last=${frame.slice(0, 500)}`);
}

async function waitReal(
	predicate: () => boolean,
	timeoutMs = 3000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await flushMicrotasks(20);
	}
	throw new Error("timed out waiting for real condition");
}

describe("S2 session rows, banners and theme", () => {
	test("shows fleet glyphs, labels, hides settled and toggles settled", async () => {
		const world = makeWorld();
		world.sessions = [
			makeSession({
				id: "ses_avulsa",
				projectId: null,
				title: "avulsa one",
				agentState: "working",
				lastActiveAt: "2026-12-30T09:59:00.000Z",
			}),
			makeSession({
				id: "ses_project",
				title: "Shell",
				agentState: "needs_input",
				worktree: {
					provider: "fob",
					path: "/tmp/wt-2",
					label: "fob#2",
					state: "leased",
					reason: null,
				},
			}),
			makeSession({
				id: "ses_gate",
				title: "Onda 2 Kiro CLI",
				agentState: "needs_input",
			}),
			makeSession({
				id: "ses_settled",
				title: "sessão assentada",
				settled: true,
				agentState: "done",
			}),
		];
		world.approvals = [makeApproval({ sourceId: "ses_gate" })];
		const { client } = createClientWithControl(world, { name: "c1" });
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			renderOptions,
		);
		try {
			let frame = await setup.waitForFrame((text) => text.includes("fob#2"));
			expect(frame).toContain("● avulsa one");
			expect(frame).toContain("avulsa");
			expect(frame).toContain("✋ Shell fob#2");
			expect(frame).toContain("gate");
			expect(frame).not.toContain("sessão assentada");
			expect(frame).toContain("⚡ 2 pendentes");
			expect(frame).toContain("◨ 1");
			expect(frame).toContain("Needs You 1");

			// Enter NORMAL, then Leader s focuses Sessions; shift+s toggles settled visibility.
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await actNow(() => setup.mockInput.pressKey("s"));
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey("s", { shift: true }));
			frame = await setup.waitForFrame((text) => text.includes("sessão assentada"));
			expect(frame).toContain("✓ sessão assentada");

			// s on the active row toggles settled via PATCH.
			await actNow(() => setup.mockInput.pressKey("s"));
			await setup.waitFor(() => world.updated.length === 1);
			expect(world.updated[0]).toEqual({ id: "ses_gate", input: { settled: true } });
		} finally {
			await setup.dispose();
		}
	});

	test("config events repaint, show config: ok, and render/clear the invalid banner", async () => {
		const world = makeWorld();
		world.config = makeConfig({
			theme: {
				activeTheme: "omarchy",
				name: "ristretto",
				source: "omarchy",
				mode: "dark",
				palette,
				backgroundMode: "theme",
				error: null,
			},
		});
		const { client, control } = createClientWithControl(world, { name: "c1" });
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			renderOptions,
		);
		try {
			await setup.waitForFrame((text) => text.includes("◈ omarchy:ristretto"));
			const updatedConfig = makeConfig({
				revision: 2,
				theme: {
					activeTheme: "omarchy",
					name: "ristretto",
					source: "omarchy",
					mode: "dark",
					palette: { ...palette, accent: "#f5c2e7" },
					backgroundMode: "theme",
					error: null,
				},
			});
			await actNow(() => control.emitDaemon("config", updatedConfig));
			const okFrame = await setup.waitForFrame((text) => text.includes("config: ok"));
			expect(okFrame).toContain("config: ok");

			const invalid = {
				...updatedConfig,
				revision: 3,
				errors: [
					{
						code: "config_invalid" as const,
						key: "ui.leader_ui",
						message: "bad value",
						line: 4,
					},
				],
			};
			await actNow(() => control.emitDaemon("config", invalid));
			const bannerFrame = await setup.waitForFrame((text) =>
				text.includes("config.toml inválido: ui.leader_ui - bad value (linha 4)"),
			);
			expect(bannerFrame).toContain("config.toml inválido");
			expect(bannerFrame).toContain("◈ omarchy:ristretto");

			const recovered = { ...updatedConfig, revision: 4 };
			await actNow(() => control.emitDaemon("config", recovered));
			await setup.waitForFrame((text) => !text.includes("config.toml inválido:"));
		} finally {
			await setup.dispose();
		}
	});

	test("surface backgrounds off stay unset and a surface hex value is used as given", async () => {
		const world = makeWorld();
		const config = makeConfig();
		config.background.surfaces.sidebar.left.background = "off";
		config.background.surfaces.sidebar.right.background = "#AABBCC";
		config.background.surfaces.center.background = "off";
		world.config = config;
		const { client } = createClientWithControl(world, { name: "c1" });
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			renderOptions,
		);
		try {
			await setup.waitForFrame((text) => text.includes("Sessions 1"));
			const captured = setup.captureSpans();
			const findSpan = (needle: string) => {
				for (const line of captured.lines) {
					for (const span of line.spans) {
						if (span.text.includes(needle)) return span;
					}
				}
				return null;
			};
			const leftSpan = findSpan("Sessions");
			expect(leftSpan).not.toBeNull();
			const rightSpan = findSpan("Limits");
			expect(rightSpan).not.toBeNull();
			expect(hexOfRgba(rightSpan!.bg)).toBe("#aabbcc");
			expect(hexOfRgba(leftSpan!.bg)).not.toBe(palette.bg);
			expect(hexOfRgba(leftSpan!.bg)).not.toBe("#aabbcc");
		} finally {
			await setup.dispose();
		}
	});
});

describe("S2 reconnect", () => {
	test("drops show reconnect banner, retry with daemon.json, resume after lastSeq and refetch on new instance", async () => {
		const world = makeWorld();
		const { client: firstClient, control: firstControl } = createClientWithControl(world, {
			name: "c1",
			failDaemonAfterMs: 120,
		});
		const secondHandlers = {
			session: [] as Array<{ id: string; onEvent: (event: SseEvent) => void }>,
			daemon: [] as Array<(event: SseEvent) => void>,
		};
		const secondClient = makeClientWithHandlers(
			world,
			{ name: "c2", autoSnapshot: true },
			secondHandlers,
		);
		let rediscoverCalls = 0;
		const targets: ReconnectTarget[] = [];
		let createdClient: AuroraClient | null = null;
		const setup = await testRender(
			<TuiApp
				client={firstClient}
				initialCwd="/tmp/work"
				statePath={null}
				initialInstanceId="inst-1"
				rediscover={async () => {
					rediscoverCalls += 1;
					const target = { baseUrl: "http://127.0.0.1:2", token: "new-token", instanceId: "inst-2" };
					targets.push(target);
					return target;
				}}
				createClient={(target) => {
					expect(target.token).toBe("new-token");
					world.health = { ...world.health, instanceId: "inst-2" };
					createdClient = secondClient;
					return secondClient;
				}}
				onQuit={() => {}}
			/>,
			renderOptions,
		);
		try {
			// Establish lastSeq with a session resync before reconnecting.
			await setup.waitFor(() => world.sessionStreamCalls.length >= 1);
			await actNow(() =>
				firstControl.emitSession("ses_project", "resync", {
					headSeq: 5,
					rev: 5,
					session: makeSession({ headSeq: 5 }),
					turns: [],
					toolStates: [],
					fragment: null,
					entries: [],
				}),
			);
			const bannerFrame = await waitRealFrame(setup, (text) =>
				text.includes("daemon desconectado - reconectando em 0.25s"),
			);
			expect(bannerFrame).toContain("◌ daemon");
			await waitReal(() => rediscoverCalls === 1, 2000);
			expect(world.health.instanceId).toBe("inst-2");
			const reconnectedFrame = await waitRealFrame(
				setup,
				(text) => text.includes("● daemon v2") && !text.includes("daemon desconectado"),
			);
			expect(reconnectedFrame).not.toContain("daemon desconectado");
			expect(createdClient).not.toBeNull();
			await waitReal(() => world.sessionStreamCalls.some((call) => call.client === "c2"), 2000);
			const resumed = world.sessionStreamCalls.find((call) => call.client === "c2");
			expect(resumed?.id).toBe("ses_project");
			expect(resumed?.after).toBe(5);
			await waitReal(() => world.sessionsFetches >= 2, 2000);
			await actNow(() => {
				for (const handler of secondHandlers.daemon) {
					handler({
						event: "snapshot",
						data: {
							config: world.config,
							sessions: world.sessions,
							pendingCount: 0,
						},
						rawData: "{}",
					});
				}
			});
			expect(firstClient).toBeDefined();
		} finally {
			await setup.dispose();
		}
	});

	test("failed reconnect attempts back off 250ms then 500ms and never retry sooner", async () => {
		const world = makeWorld();
		const { client } = createClientWithControl(world, { name: "c1", failDaemonStream: true });
		const rediscoverTimes: number[] = [];
		const start = Date.now();
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				rediscover={async () => {
					rediscoverTimes.push(Date.now() - start);
					return null;
				}}
				onQuit={() => {}}
			/>,
			renderOptions,
		);
		try {
			await waitRealFrame(setup, (text) => text.includes("reconectando em 0.25s"));
			await waitReal(() => rediscoverTimes.length >= 1, 2000);
			expect(rediscoverTimes[0] ?? 0).toBeGreaterThanOrEqual(230);
			const second = await waitRealFrame(setup, (text) => text.includes("reconectando em 0.5s"));
			expect(second).toContain("0.5s");
			await waitReal(() => rediscoverTimes.length >= 2, 2000);
			expect((rediscoverTimes[1] ?? 0) - (rediscoverTimes[0] ?? 0)).toBeGreaterThanOrEqual(380);
		} finally {
			await setup.dispose();
		}
	});

	test("protocol mismatch on reconnect stops retrying with the pinned message", async () => {
		const world = makeWorld();
		const { client } = createClientWithControl(world, { name: "c1", failDaemonStream: true });
		let rediscoverCalls = 0;
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				rediscover={async () => {
					rediscoverCalls += 1;
					return { baseUrl: "http://127.0.0.1:2", token: "t" };
				}}
				createClient={() => {
					world.health = { ...world.health, protocolVersion: 1 };
					return createClientWithControl(world, { name: "old" }).client;
				}}
				onQuit={() => {}}
			/>,
			renderOptions,
		);
		try {
			const frame = await waitRealFrame(setup, (text) =>
				text.includes(
					"daemon protocolo 1; pare com aurora daemon stop (recusa com turnos ativos)",
				),
			);
			expect(frame).toContain("◌ daemon");
			const callsAtStop = rediscoverCalls;
			await flushMicrotasks(600);
			expect(rediscoverCalls).toBe(callsAtStop);
		} finally {
			await setup.dispose();
		}
	});

	test("sending while disconnected keeps the composer text and does not queue", async () => {
		const world = makeWorld();
		const { client } = createClientWithControl(world, { name: "c1", failDaemonStream: true });
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				rediscover={async () => null}
				onQuit={() => {}}
			/>,
			renderOptions,
		);
		try {
			await waitRealFrame(setup, (text) => text.includes("daemon desconectado"));
			await actNow(async () => {
				await setup.mockInput.typeText("guardada");
				setup.mockInput.pressEnter();
				await Promise.resolve();
			});
			const frame = await setup.waitForFrame((text) =>
				text.includes("sem conexão - mensagem não enviada"),
			);
			expect(frame).toContain("guardada");
			expect(world.sent).toEqual([]);
			expect(world.created).toEqual([]);
		} finally {
			await setup.dispose();
		}
	});
});
