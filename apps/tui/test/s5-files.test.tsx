import { describe, expect, test } from "bun:test";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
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
import { TuiApp, type TuiAppProps } from "../src/app/index";
import type { CockpitSpawnedProcess } from "../src/features/cockpit";
import {
	type AuroraClient,
	type FileContentResponse,
	type FileEntry,
	type FilesResponse,
	type FilesScope,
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

function makeProject(overrides: Partial<Project> = {}): Project {
	return { id: "prj_1", name: "aurora", rootPath: "/tmp/project", defaultBranch: "main", approvalPolicy: "ask", status: "active", createdAt: "2026-12-30T09:00:00.000Z", ...overrides };
}

class FilesFakeClient implements AuroraClient {
	config = makeConfig();
	sessions: Session[] = [makeSession()];
	projects: Project[] = [makeProject()];
	rootPath = "/tmp/project";
	filesByPath = new Map<string, FileEntry[]>();
	contentByPath = new Map<string, FileContentResponse>();
	getFilesCalls: Array<{ scope: FilesScope; id?: string; path?: string }> = [];
	rootCalls: string[] = [];
	approvalHandlers: Array<(event: SseEvent) => void> = [];
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	daemonHandlers: Array<(event: SseEvent) => void> = [];

	async getHealth(): Promise<HealthResponse> {
		return { status: "ok", protocolVersion: 2, instanceId: "inst-1", pid: 1, uptimeMs: 1, activeSessions: 0, pendingApprovals: 0 };
	}
	async getConfig() { return this.config; }
	async getSessions() { return [...this.sessions]; }
	async getProjects() { return [...this.projects]; }
	async getApprovals() { return { approvals: [] as Approval[], pendingCount: 0, rev: 0 }; }
	async createSession() { return makeSession(); }
	async createProject(input: { name: string; rootPath: string }) { return makeProject({ id: "prj_new", name: input.name, rootPath: input.rootPath }); }
	async getFiles(input: { scope: FilesScope; id?: string; path?: string }): Promise<FilesResponse> {
		this.getFilesCalls.push(input);
		const path = input.path ?? "";
		const rootPath = input.scope === "projects_root" ? "/tmp/Projects" : this.rootPath;
		return {
			root: { kind: input.scope, label: "main", path: rootPath },
			path,
			entries: this.filesByPath.get(path) ?? [],
			truncated: false,
		};
	}
	async getSessionRoot(sessionId: string) {
		this.rootCalls.push(sessionId);
		return { root: { kind: "project", path: this.rootPath, label: "main" } };
	}
	async getFilesContent(input: { scope: FilesScope; id?: string; path: string }): Promise<FileContentResponse> {
		const found = this.contentByPath.get(input.path);
		if (found !== undefined) return found;
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async updateSession(_id: string, input: UpdateSessionInput) { return { ...makeSession(), ...input }; }
	async resolveApproval(id: string): Promise<Approval> {
		return {
			id, kind: "tool_permission", sourceType: "session", sourceId: "ses_1", sourceTurnId: null,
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
}

const opts = { width: 148, height: 40, exitOnCtrlC: false, kittyKeyboard: true } as const;

async function actNow(fn: () => void | Promise<void>, waitMs = 5): Promise<void> {
	await act(async () => {
		await fn();
		await new Promise((resolve) => setTimeout(resolve, waitMs));
	});
}

async function pressKeys(
	setup: Awaited<ReturnType<typeof testRender>>,
	keys: string[],
): Promise<void> {
	for (const key of keys) {
		if (key === "enter") await actNow(() => setup.mockInput.pressEnter());
		else if (key === "escape") await actNow(() => setup.mockInput.pressEscape());
		else await actNow(() => setup.mockInput.pressKey(key));
	}
}

async function waitRealFrame(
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

describe("S5 Files tab and editor preview", () => {
	test("Files lists roots, navigates directories, goes up to projects_root and re-roots on project switch", async () => {
		const client = new FilesFakeClient();
		client.projects = [
			makeProject({ id: "prj_wrong", rootPath: "/tmp/Elsewhere/proj-dir" }),
			makeProject({ id: "prj_1", rootPath: "/tmp/Projects/proj-dir" }),
		];
		client.filesByPath.set("", [
			{ name: "src", kind: "dir", size: 0, git: null, sensitive: false },
			{ name: "a.ts", kind: "file", size: 10, git: "M", sensitive: false },
			{ name: ".env", kind: "file", size: 5, git: null, sensitive: true },
		]);
		client.filesByPath.set("src", [
			{ name: "nested.ts", kind: "file", size: 3, git: "?", sensitive: false },
		]);
		client.contentByPath.set("src/nested.ts", {
			path: "src/nested.ts", size: 17, binary: false, contentOmitted: null, truncated: false, text: "const n = 1;\n",
		});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "f"]);
			const files = await waitRealFrame(setup, (text) =>
				text.includes("/tmp/project") && text.includes("src/") && text.includes("a.ts"),
			);
			expect(client.getFilesCalls.some((call) => call.scope === "session" && call.id === "ses_1" && call.path === "")).toBe(true);
			expect(files).toContain(".env");
			expect(files).toContain("[sensível]");
			expect(files).toContain("[u] ~/Projects");
			expect(files).toContain("j/k mover");

			// j/k selection and enter into src, then u back and up to projects_root.
			await actNow(() => setup.mockInput.pressEnter());
			const nested = await waitRealFrame(setup, (text) => text.includes("nested.ts"));
			expect(nested).toContain("/src");
			await actNow(() => setup.mockInput.pressKey("u"));
			await waitRealFrame(setup, (text) => text.includes("a.ts") && !text.includes("nested.ts"));
			client.filesByPath.set("", [
				{ name: "proj-dir", kind: "dir", size: 0, git: null, sensitive: false },
			]);
			await actNow(() => setup.mockInput.pressKey("u"));
			const projectsRoot = await waitRealFrame(setup, (text) => text.includes("proj-dir") && text.includes("(projeto)"));
			expect(projectsRoot).not.toContain("[u] ~/Projects");

			// Enter on a registered project directory switches context and re-roots Files.
			await actNow(() => setup.mockInput.pressEnter());
			await waitRealFrame(setup, (text) => text.includes("Board do FactoryRun") && text.includes("proj-dir"));
			await waitRealFrame(setup, () =>
				client.getFilesCalls.some((call) => call.scope === "project" && call.id === "prj_1"),
			);
			expect(setup.captureCharFrame()).toContain("Board (aurora)");
		} finally {
			await setup.dispose();
		}
	});

	test("editor preview splits at >=120, becomes tab 3 below 120, keeps draft and supports scrolling/closing", async () => {
		const client = new FilesFakeClient();
		client.filesByPath.set("", [
			{ name: "a.ts", kind: "file", size: 10, git: null, sensitive: false },
			{ name: "long.txt", kind: "file", size: 100, git: null, sensitive: false },
		]);
		const manyLines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
		client.contentByPath.set("a.ts", {
			path: "a.ts", size: 16, binary: false, contentOmitted: null, truncated: false, text: "const a = 1;\n",
		});
		client.contentByPath.set("long.txt", {
			path: "long.txt", size: manyLines.length, binary: false, contentOmitted: null, truncated: false, text: manyLines,
		});
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(async () => {
				await setup.mockInput.typeText("meu rascunho");
			});
			await setup.waitForFrame((text) => text.includes("meu rascunho"));
			await actNow(() => setup.mockInput.pressEscape());
			await setup.waitForFrame((text) => text.includes("NORMAL: i digitar"));
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("a.ts"));
			// selected is a.ts (index 0); enter opens preview split right of Chat.
			await actNow(() => setup.mockInput.pressEnter());
			const split = await waitRealFrame(setup, (text) =>
				text.includes("a.ts · somente leitura") && text.includes("CHAT ·"),
			);
			expect(split).toContain("1 const a = 1;");
			expect(split).toContain("meu rascunho");
			expect(split).toContain("[1 Chat]");
			expect(split).not.toContain("[3 Editor]");

			// Resize below 120 moves editor to the 3 Editor tab.
			setup.resize(119, 40);
			const laptop = await waitRealFrame(setup, (text) =>
				text.includes("[3 Editor]") && text.includes("a.ts · somente leitura"),
			);
			expect(laptop).not.toContain("CHAT · aurora");
			setup.resize(148, 40);
			await waitRealFrame(setup, (text) => text.includes("CHAT ·") && text.includes("a.ts · somente leitura"));

			// q closes the preview and returns to Chat with draft intact.
			await actNow(() => setup.mockInput.pressKey("q"));
			const closed = await waitRealFrame(setup, (text) =>
				text.includes("CHAT ·") && !text.includes("somente leitura"),
			);
			expect(closed).toContain("meu rascunho");

			// Reopen from Files and use escape to close; also check scrolling with j/k/g/G.
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("long.txt"));
			await actNow(() => setup.mockInput.pressEscape());
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("long.txt"));
			await actNow(() => setup.mockInput.pressKey("j"));
			await actNow(() => setup.mockInput.pressEnter());
			await waitRealFrame(setup, (text) => text.includes("long.txt · somente leitura"));
			await actNow(() => setup.mockInput.pressKey("j"));
			await waitRealFrame(setup, (text) => text.includes("2 line 2"));
			await actNow(() => setup.mockInput.pressKey("g", { shift: true }));
			await waitRealFrame(setup, (text) => text.includes("40 line 40"));
			await actNow(() => setup.mockInput.pressKey("g"));
			await waitRealFrame(setup, (text) => text.includes("1 line 1"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitRealFrame(setup, (text) => !text.includes("long.txt · somente leitura"));
		} finally {
			await setup.dispose();
		}
	});

	test("resize traversal at 184/154/120/119/90/89 keeps the layout and editor placement coherent", async () => {
		const client = new FilesFakeClient();
		client.filesByPath.set("", [{ name: "a.ts", kind: "file", size: 10, git: null, sensitive: false }]);
		client.contentByPath.set("a.ts", { path: "a.ts", size: 5, binary: false, contentOmitted: null, truncated: false, text: "hi\n" });
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} />,
			{ width: 184, height: 50, exitOnCtrlC: false, kittyKeyboard: true },
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("a.ts"));
			await actNow(() => setup.mockInput.pressEnter());
			await waitRealFrame(setup, (text) => text.includes("a.ts · somente leitura"));
			for (const [width, height] of [[154, 40], [120, 40], [119, 34], [90, 30], [89, 30], [120, 40]] as const) {
				setup.resize(width, height);
				const frame = await waitRealFrame(setup, (text) => text.includes("a.ts · somente leitura"));
				if (width >= 120) {
					expect(frame).toContain("CHAT ·");
				} else {
					expect(frame).not.toContain("CHAT ·");
				}
			}
		} finally {
			await setup.dispose();
		}
	});
});

type SpawnRecord = {
	command: string;
	args: readonly string[];
	options: { cwd: string; env: Record<string, string | undefined>; stdio: string };
	finish: () => void;
};

function editorHarness(root: string, env: Record<string, string | undefined>) {
	const spawns: SpawnRecord[] = [];
	const events: string[] = [];
	const handlers = new Map<string, () => void>();
	const processRef = {
		on(event: string, listener: () => void) {
			handlers.set(event, listener);
			return processRef;
		},
		off(event: string, listener: () => void) {
			if (handlers.get(event) === listener) handlers.delete(event);
			return processRef;
		},
	};
	const props: Partial<TuiAppProps> = {
		env,
		spawnProcess: (command, args, options): CockpitSpawnedProcess => {
			events.push("spawn");
			const listeners = new Map<string, (...args: unknown[]) => void>();
			const child = {
				once(event: string, listener: (...args: unknown[]) => void) {
					listeners.set(event, listener);
					return child;
				},
			};
			const record: SpawnRecord = {
				command,
				args,
				options,
				finish: () => {
					const close = listeners.get("close");
					if (close !== undefined) close(0);
				},
			};
			spawns.push(record);
			return child;
		},
		rendererControl: {
			async suspend() {
				events.push("suspend");
			},
			async resume() {
				events.push("resume");
			},
		},
		processRef,
		sleep: async (ms: number) => {
			events.push(`sleep:${ms}`);
		},
		stdin: {
			resume: () => events.push("stdin:resume"),
			pause: () => events.push("stdin:pause"),
		},
	};
	void root;
	return { spawns, events, handlers, props };
}

describe("S5 $EDITOR handoff", () => {
	test("suspends, passes -- absolute paths, ignores SIGINT/SIGQUIT, discards stdin and resumes", async () => {
		const root = mkdtempSync(join(tmpdir(), "aurora-s5-editor-"));
		writeFileSync(join(root, "+!x"), "x\n");
		writeFileSync(join(root, "-c"), "c\n");
		writeFileSync(join(root, "--cmd=x"), "cmd\n");
		const client = new FilesFakeClient();
		client.rootPath = root;
		client.filesByPath.set("", [
			{ name: "+!x", kind: "file", size: 2, git: null, sensitive: false },
			{ name: "-c", kind: "file", size: 2, git: null, sensitive: false },
			{ name: "--cmd=x", kind: "file", size: 4, git: null, sensitive: false },
		]);
		const harness = editorHarness(root, { ...process.env, EDITOR: "code -w" });
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				{...harness.props}
			/>,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("+!x"));
			await actNow(() => setup.mockInput.pressKey("e"));
			await setup.waitFor(() => harness.spawns.length === 1);
			expect(harness.events.slice(0, 2)).toEqual(["suspend", "spawn"]);
			expect(harness.handlers.has("SIGINT")).toBe(true);
			expect(harness.handlers.has("SIGQUIT")).toBe(true);
			for (const filename of ["+!x", "-c", "--cmd=x"]) {
				if (filename !== "+!x") {
					const index = ["+!x", "-c", "--cmd=x"].indexOf(filename);
					await actNow(() => setup.mockInput.pressKey("k"));
					for (let count = 0; count < index; count += 1) {
						await actNow(() => setup.mockInput.pressKey("j"));
					}
					await actNow(() => setup.mockInput.pressKey("e"));
					await setup.waitFor(() => harness.spawns.length === index + 1);
				}
				const record = harness.spawns[harness.spawns.length - 1]!;
				expect(record.command).toBe("/bin/sh");
				expect(record.args.slice(0, 4)).toEqual(["-c", 'exec $EDITOR "$@"', "aurora-editor", "--"]);
				expect(record.args[4]).toBe(join(realRoot(root), filename));
				expect(record.options.cwd).toBe(realRoot(root));
				expect(record.options.env.EDITOR).toBe("code -w");
				expect(record.options.stdio).toBe("inherit");
				record.finish();
				await setup.waitFor(() => harness.events.includes("resume") && !harness.handlers.has("SIGINT"));
				await setup.waitFor(() => harness.events.includes("stdin:resume"));
				expect(harness.events).toContain("sleep:50");
				expect(harness.events).toContain("stdin:pause");
			}
		} finally {
			await setup.dispose();
		}
	});

	test("sets NVIM_APPNAME for nvim when aurora-nvim config exists and refuses symlinks/FIFOs/outside parents", async () => {
		const root = mkdtempSync(join(tmpdir(), "aurora-s5-editor2-"));
		const xdg = mkdtempSync(join(tmpdir(), "aurora-s5-xdg-"));
		mkdirSync(join(xdg, "aurora-nvim"), { recursive: true });
		writeFileSync(join(root, "ok.ts"), "ok\n");
		const outside = mkdtempSync(join(tmpdir(), "aurora-s5-outside-"));
		writeFileSync(join(outside, "passwd"), "secret\n");
		symlinkSync("/etc/hostname", join(root, "sym.txt"));
		spawnSync("mkfifo", [join(root, "fifo.txt")]);
		symlinkSync(outside, join(root, "sub"));
		const client = new FilesFakeClient();
		client.rootPath = root;
		client.filesByPath.set("", [
			{ name: "ok.ts", kind: "file", size: 3, git: null, sensitive: false },
			{ name: "sym.txt", kind: "file", size: 3, git: null, sensitive: false },
			{ name: "fifo.txt", kind: "file", size: 3, git: null, sensitive: false },
		]);
		client.filesByPath.set("sub", [
			{ name: "passwd", kind: "file", size: 7, git: null, sensitive: false },
		]);
		const harness = editorHarness(root, { ...process.env, EDITOR: "nvim", XDG_CONFIG_HOME: xdg });
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				{...harness.props}
			/>,
			opts,
		);
		try {
			await setup.waitForFrame((text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await pressKeys(setup, [" ", "f"]);
			await waitRealFrame(setup, (text) => text.includes("ok.ts"));
			await actNow(() => setup.mockInput.pressKey("e"));
			await setup.waitFor(() => harness.spawns.length === 1);
			expect(harness.spawns[0]?.options.env.NVIM_APPNAME).toBe("aurora-nvim");
			harness.spawns[0]?.finish();
			await setup.waitFor(() => !harness.handlers.has("SIGINT"));

			// symlink and FIFO entries are refused before spawning.
			await actNow(() => setup.mockInput.pressKey("j"));
			await actNow(() => setup.mockInput.pressKey("e"));
			await actNow(() => {}, 30);
			expect(harness.spawns).toHaveLength(1);
			await actNow(() => setup.mockInput.pressKey("j"));
			await actNow(() => setup.mockInput.pressKey("e"));
			await actNow(() => {}, 30);
			expect(harness.spawns).toHaveLength(1);

			// A path whose parent symlink leaves the root is refused.
			client.filesByPath.set("", [{ name: "sub", kind: "dir", size: 0, git: null, sensitive: false }]);
			await actNow(() => setup.mockInput.pressKey("u"));
			await waitRealFrame(setup, (text) => text.includes("sub/"));
			await actNow(() => setup.mockInput.pressEnter());
			await waitRealFrame(setup, (text) => text.includes("passwd"));
			await actNow(() => setup.mockInput.pressKey("e"));
			await actNow(() => {}, 30);
			expect(harness.spawns).toHaveLength(1);
		} finally {
			await setup.dispose();
		}
	});
});

function realRoot(path: string): string {
	return require("node:fs").realpathSync(path);
}
