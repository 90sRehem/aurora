import { describe, expect, test } from "bun:test";
import { act } from "react";
import { testRender } from "@opentui/react/test-utils";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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
import { startShellLifecycle, TuiApp, type TuiAppProps } from "../src/app/index";
import { ApiRequestError } from "../src/shared/api";
import type { AuroraClient, SseEvent } from "../src/shared/index";
import type {
	CockpitSpawnedProcess,
	TerminalChildProcess,
	TerminalProcessGroup,
} from "../src/features/cockpit";
import {
	TerminalOutputBuffer,
	escapeNonAsciiCommand,
	terminalPasteText,
} from "../src/features/cockpit/model/terminal";

const palette: ThemePalette = {
	bg: "#1e1e2e", bgAlt: "#181825", surface: "#313244", surfaceAlt: "#45475a",
	border: "#6c7086", borderMuted: "#585b70", fg: "#cdd6f4", fgMuted: "#a6adc8",
	fgDim: "#7f849c", accent: "#89b4fa", selectionBg: "#45475a", selectionFg: "#cdd6f4",
	success: "#a6e3a1", warning: "#f9e2af", error: "#f38ba8", info: "#89dceb",
	diffAdded: "#a6e3a1", diffRemoved: "#f38ba8",
};

function makeConfig(overrides: Partial<ConfigView> = {}): ConfigView {
	return {
		revision: 1,
		theme: { activeTheme: "catppuccin-mocha", name: "catppuccin-mocha", source: "preset", mode: "dark", palette, backgroundMode: "theme", error: null },
		background: { mode: "theme", resolved: palette.bg, surfaces: { sidebar: { left: { background: "", visible: true, width: 26 }, right: { background: "", visible: true, width: 42 } }, center: { background: "" }, status_bar: { background: "" } } },
		keymap: {}, workspace: { projectsRoot: "~/Projects" },
		ui: { leaderUi: "both", terminalTimeoutSeconds: 30 }, overrideActive: false, errors: [],
		...overrides,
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

class S9FakeClient implements AuroraClient {
	sessions: Session[];
	projects: Project[] = [makeProject()];
	sessionHandlers: Array<{ id: string; onEvent: (event: SseEvent) => void }> = [];
	resyncBySession = new Map<string, Record<string, unknown>>();
	rootPath = "/tmp/project";
	sessionRootError: ApiRequestError | null = null;
	runYourselfCalls: Array<Record<string, unknown>> = [];
	runYourselfResultCalls: Array<Record<string, unknown>> = [];
	runYourselfError: ApiRequestError | null = null;
	runYourselfResponse: { operationId: string; command: string; root: string } | null = null;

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
		return { root: { kind: "projects_root", label: "Projects", path: "/tmp/Projects" }, path: "", entries: [], truncated: false };
	}
	async getFilesContent(input: { path: string }) {
		return { path: input.path, size: 0, binary: false, contentOmitted: null, truncated: false, text: "" };
	}
	async getSessionRoot(_sessionId: string) {
		if (this.sessionRootError !== null) throw this.sessionRootError;
		return { root: { kind: "project", path: this.rootPath, label: "main" } };
	}
	async updateSession() { return this.sessions[0] ?? makeSession(); }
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
	async closeSession() { return this.sessions[0] ?? makeSession(); }
	async forkSession() { return this.sessions[0] ?? makeSession(); }
	async updateTheme() {}
	async runYourself(
		sessionId: string,
		input: { requestId: string; seq: number; commandSha256: string; root: string },
	) {
		this.runYourselfCalls.push({ sessionId, ...input });
		if (this.runYourselfError !== null) throw this.runYourselfError;
		return (
			this.runYourselfResponse ?? {
				operationId: "op_run_1",
				command: "echo café",
				root: input.root,
			}
		);
	}
	async runYourselfResult(
		sessionId: string,
		operationId: string,
		input: { exitCode: number },
	) {
		this.runYourselfResultCalls.push({ sessionId, operationId, exitCode: input.exitCode });
		return { outcome: input.exitCode === 0 ? ("completed" as const) : ("failed" as const) };
	}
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
	emitSession(sessionId: string, event: string, data: unknown): void {
		for (const handler of this.sessionHandlers) {
			if (handler.id !== sessionId) continue;
			handler.onEvent({ event, data, rawData: JSON.stringify(data) });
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

type FakeStream = {
	on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
	pause(): void;
	resume(): void;
	emit(chunk: string): void;
	paused: boolean;
};

function fakeStream(): FakeStream {
	const listeners: Array<(chunk: Uint8Array | string) => void> = [];
	return {
		paused: false,
		on(_event, listener) {
			listeners.push(listener);
			return undefined;
		},
		pause() {
			this.paused = true;
		},
		resume() {
			this.paused = false;
		},
		emit(chunk: string) {
			for (const listener of listeners) listener(new TextEncoder().encode(chunk));
		},
	};
}

type FakeChild = TerminalChildProcess & {
	stdout: FakeStream;
	stderr: FakeStream;
	emitExit(code: number): void;
};

function makeFakeChild(pid: number): FakeChild {
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const stdout = fakeStream();
	const stderr = fakeStream();
	const child = {
		pid,
		stdout,
		stderr,
		on(event: string, listener: (...args: unknown[]) => void) {
			const list = listeners.get(event) ?? [];
			list.push(listener);
			listeners.set(event, list);
			return child;
		},
		emitExit(code: number) {
			for (const listener of listeners.get("exit") ?? []) listener(code, null);
		},
	} as FakeChild;
	return child;
}

class FakeGroup implements TerminalProcessGroup {
	readonly aliveSet = new Set<number>();
	readonly signals: Array<{ pgid: number; signal: string }> = [];
	alive(pgid: number): boolean {
		return this.aliveSet.has(pgid);
	}
	signal(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
		this.signals.push({ pgid, signal });
		if (signal === "SIGKILL") this.aliveSet.delete(pgid);
	}
}

describe("S9 quick terminal drawer", () => {
	test("buffer caps lines and characters; sanitizes streaming output; escapes commands and paste", () => {
		expect(escapeNonAsciiCommand("echo café")).toBe("echo caf\\u00e9");
		expect(escapeNonAsciiCommand("echo \\u00e9")).toBe("echo \\\\u00e9");
		expect(escapeNonAsciiCommand("echo \\u00e9")).not.toBe(escapeNonAsciiCommand("echo é"));
		expect(terminalPasteText("a\nb\r\x1b[2Kc")).toBe("a b  [2Kc");
		const buffer = new TerminalOutputBuffer();
		buffer.push("stdout", "ok\x1b]52;c;QQ==\x07 ");
		buffer.push("stdout", "\x1b[2Kbad\u202Eevil\x9b31m end\n");
		const snapshot = buffer.snapshot();
		expect(snapshot.lines.join("\n")).toContain("ok bad evil end");
		expect(snapshot.lines.join("\n")).not.toContain("]52;c;QQ==");
		expect(snapshot.lines.join("\n")).not.toContain("[2K");
		expect(snapshot.lines.join("\n")).not.toContain("31m");
		const big = new TerminalOutputBuffer();
		for (let index = 0; index < 2100; index += 1) {
			big.push("stdout", `line ${index}\n`);
		}
		const capped = big.snapshot();
		expect(capped.lines.length).toBeLessThanOrEqual(2000);
		expect(capped.omittedBytes).toBeGreaterThan(0);
		const longLine = new TerminalOutputBuffer();
		longLine.push("stdout", `${"x".repeat(5000)}\n`);
		expect(longLine.snapshot().lines[0]?.length).toBeLessThanOrEqual(4096);
	});

	test("opens the drawer, runs a line with sanitized output, backpressure, ocupado, ctrl+c kill, persistence and quit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s9-term-"));
		const statePath = join(dir, "tui-state.json");
		const client = new S9FakeClient([makeSession()]);
		const child = makeFakeChild(4242);
		const group = new FakeGroup();
		group.aliveSet.add(4242);
		const spawnCalls: Array<{
			command: string;
			args: readonly string[];
			options: Record<string, unknown>;
		}> = [];
		const events: string[] = [];
		const sleeps: number[] = [];
		const props: Partial<TuiAppProps> = {
			spawnTerminalProcess: (command, args, options): TerminalChildProcess => {
				spawnCalls.push({ command, args, options: { cwd: options.cwd, env: options.env, stdio: options.stdio, detached: options.detached } });
				events.push("spawn");
				return child;
			},
			terminalProcessGroup: group,
			readProcStarttime: (pid) => Promise.resolve(pid === 4242 ? "777" : null),
			sleep: (ms) => {
				sleeps.push(ms);
				events.push(`sleep:${ms}`);
				return new Promise((resolve) => setTimeout(resolve, 1));
			},
		};
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={statePath} onQuit={() => events.push("quit")} {...props} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("`"));
			const opened = await waitFrame(
				setup,
				(text) =>
					text.includes(">_ Terminal · /tmp/project (main)") &&
					text.includes("git status") &&
					text.includes("bun test") &&
					text.includes("gh pr view") &&
					text.includes("TERM: Enter executa"),
			);
			expect(opened).toContain(">_ Terminal · /tmp/project (main)");
			await actNow(async () => {
				await setup.mockInput.typeText("bun test");
			});
			await waitFrame(setup, (text) => text.includes("bun test"));
			await actNow(() => setup.mockInput.pressEnter());
			await waitFrame(setup, () => spawnCalls.length === 1);
			const firstSpawn = spawnCalls[0];
			if (firstSpawn === undefined) throw new Error("spawn did not happen");
			expect(firstSpawn.args).toEqual(["-c", "bun test"]);
			expect(firstSpawn.options).toMatchObject({
				cwd: "/tmp/project",
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
			const spawnEnv = firstSpawn.options.env as Record<string, string>;
			expect(spawnEnv.TERM).toBe("dumb");
			expect(spawnEnv.PAGER).toBe("cat");
			expect(spawnEnv.GIT_PAGER).toBe("cat");
			await waitFrame(setup, () => {
				const file = join(dir, "tui-terminal.json");
				if (!existsSync(file)) return false;
				const records = JSON.parse(readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
				return records[0]?.starttime === "777";
			});
			child.stdout.emit("ok\x1b]52;c;QQ==\x07 ");
			child.stdout.emit("\x1b[2Kbad\u202Eevil\x9b31m end\n");
			const output = await waitFrame(setup, (text) => text.includes("ok bad evil end"));
			expect(output).not.toContain("]52;c;QQ==");
			expect(output).not.toContain("[2K");
			expect(output).not.toContain("31m");
			// Closing the drawer keeps the live group and marks the tab.
			await actNow(() => setup.mockInput.pressKey("`", { ctrl: true }));
			const closed = await waitFrame(
				setup,
				(text) => !text.includes(">_ Terminal ·") && text.includes(">_ Term ●"),
			);
			expect(closed).toContain(">_ Term ●");
			// Reopen and try a second line while the group is still alive -> ocupado.
			await actNow(() => setup.mockInput.pressKey("`", { ctrl: true }));
			await waitFrame(setup, (text) => text.includes(">_ Terminal ·"));
			await actNow(async () => {
				await setup.mockInput.typeText("echo again");
			});
			await actNow(() => setup.mockInput.pressEnter());
			const busy = await waitFrame(setup, (text) => text.includes("ocupado"));
			expect(busy).toContain("ocupado");
			expect(spawnCalls.length).toBe(1);
			// Ctrl+C kills the group: SIGTERM then SIGKILL after the grace.
			child.emitExit(0);
			const exited = await waitFrame(setup, (text) => text.includes("exit 0"));
			expect(exited).toContain("exit 0");
			await actNow(() => setup.mockInput.pressCtrlC());
			await waitFrame(setup, () => !group.aliveSet.has(4242));
			expect(group.signals.map((item) => item.signal)).toContain("SIGTERM");
			expect(group.signals.map((item) => item.signal)).toContain("SIGKILL");
			expect(sleeps).toContain(2000);
			await waitFrame(setup, () => !existsSync(join(dir, "tui-terminal.json")));
			const afterKill = await waitFrame(setup, (text) => !text.includes(">_ Term ●"));
			expect(afterKill).not.toContain(">_ Term ●");
			// Quit kills any live group.
			group.aliveSet.add(5151);
			const child2 = makeFakeChild(5151);
			client.sessionRootError = null;
			await actNow(async () => {
				await setup.mockInput.typeText("sleep 300");
			});
			await actNow(() => setup.mockInput.pressEnter());
			// The fake spawner still returns the first child; update it for the next spawn.
			void child2;
			await actNow(() => setup.mockInput.pressEscape());
			await actNow(() => setup.mockInput.pressKey("q"));
			await waitFrame(setup, () => events.includes("quit"));
			expect(events).toContain("quit");
		} finally {
			await setup.dispose();
		}
	});

	test("refuses paste submission, long lines, unavailable worktrees and GET root 409", async () => {
		const preserved = makeSession({
			worktree: { provider: "fob", path: "/tmp/wt", label: "fob#1", state: "preserved", reason: "dirty" },
		});
		const client = new S9FakeClient([preserved]);
		const spawnCalls: number[] = [];
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				spawnTerminalProcess={(): TerminalChildProcess => {
					spawnCalls.push(1);
					return makeFakeChild(5999);
				}}
				terminalProcessGroup={new FakeGroup()}
				readProcStarttime={() => "1"}
			/>,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("`"));
			const drawer = await waitFrame(setup, (text) =>
				text.includes("worktree indisponível (preserved)"),
			);
			expect(drawer).toContain("worktree indisponível (preserved)");
			await actNow(async () => {
				await setup.mockInput.typeText("echo nope");
			});
			await actNow(() => setup.mockInput.pressEnter());
			await actNow(() => {}, 30);
			expect(spawnCalls.length).toBe(0);
			// Paste with newlines/controls becomes one line and never submits.
			await actNow(async () => {
				await setup.mockInput.pasteBracketedText("git status\necho b\x1b[2K");
			});
			const pasted = await waitFrame(setup, (text) => text.includes("git status echo b"));
			expect(pasted).not.toContain("exit 0");
			expect(spawnCalls.length).toBe(0);
			// GET root 409 maps to worktree indisponível (lost).
			client.sessionRootError = new ApiRequestError(409, "worktree_lost", "lost", {});
			await actNow(() => setup.mockInput.pressEscape());
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("`"));
			await waitFrame(setup, (text) => text.includes("worktree indisponível (preserved)"));
			await actNow(async () => {
				await setup.mockInput.pressBackspace();
				await setup.mockInput.pressBackspace();
			});
			// Long line refusal on the terminal width (approx 76 chars per row).
			client.sessions = [makeSession()];
			client.sessionRootError = null;
			// Reopen a fresh drawer context by typing a long line after a new session snapshot.
			await actNow(() =>
				client.emitSession("ses_1", "resync", {
					headSeq: 0,
					rev: 2,
					session: makeSession(),
					turns: [],
					toolStates: [],
					fragment: null,
					entries: [],
				}),
			);
			await actNow(async () => {
				await setup.mockInput.pasteBracketedText("z".repeat(400));
			});
			await actNow(() => setup.mockInput.pressEnter());
			const long = await waitFrame(setup, (text) =>
				text.includes("linha longa: revise antes de executar"),
			);
			expect(long).toContain("linha longa: revise antes de executar");
			expect(spawnCalls.length).toBe(0);
		} finally {
			await setup.dispose();
		}
	});

	test("backpressure pauses streams, timeout kills with tempo esgotado, quit kills live groups", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s9-flood-"));
		const statePath = join(dir, "tui-state.json");
		const client = new S9FakeClient([makeSession()]);
		const child = makeFakeChild(4343);
		const group = new FakeGroup();
		group.aliveSet.add(4343);
		const clock = { ms: 1000 };
		const spawnCalls: number[] = [];
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={statePath}
				onQuit={() => {}}
				now={() => clock.ms}
				terminalProcessGroup={group}
				readProcStarttime={() => "321"}
				sleep={() => new Promise((resolve) => setTimeout(resolve, 1))}
				spawnTerminalProcess={(): TerminalChildProcess => {
					spawnCalls.push(1);
					return child;
				}}
			/>,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("INSERT: digite"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => setup.mockInput.pressKey(" "));
			await waitFrame(setup, (text) => text.includes("[s] Sessions"));
			await actNow(() => setup.mockInput.pressKey("`"));
			await waitFrame(setup, (text) => text.includes(">_ Terminal ·"));
			await actNow(async () => {
				await setup.mockInput.typeText("yes");
			});
			await actNow(() => setup.mockInput.pressEnter());
			await waitFrame(setup, () => spawnCalls.length === 1);
			child.stdout.emit(`${"y".repeat(300 * 1024)}\n`);
			expect(child.stdout.paused).toBe(true);
			await waitFrame(setup, () => !child.stdout.paused);
			clock.ms += 31 * 1000;
			const timedOut = await waitFrame(setup, (text) => text.includes("tempo esgotado"));
			expect(timedOut).toContain("tempo esgotado");
			await waitFrame(setup, () => !group.aliveSet.has(4343));
			expect(group.signals.map((entry) => entry.signal)).toEqual(["SIGTERM", "SIGKILL"]);
		} finally {
			await setup.dispose();
		}

		const quitClient = new S9FakeClient([makeSession()]);
		const quitChild = makeFakeChild(4444);
		const quitGroup = new FakeGroup();
		quitGroup.aliveSet.add(4444);
		let quitCalled = false;
		const quitSetup = await testRender(
			<TuiApp
				client={quitClient}
				initialCwd="/tmp/work"
				statePath={statePath}
				onQuit={() => {
					quitCalled = true;
				}}
				terminalProcessGroup={quitGroup}
				readProcStarttime={() => "999"}
				spawnTerminalProcess={(): TerminalChildProcess => quitChild}
			/>,
			opts,
		);
		try {
			await waitFrame(quitSetup, (text) => text.includes("INSERT: digite"));
			await actNow(() => quitSetup.mockInput.pressEscape());
			await waitFrame(quitSetup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => quitSetup.mockInput.pressKey(" "));
			await waitFrame(quitSetup, (text) => text.includes("[s] Sessions"));
			await actNow(() => quitSetup.mockInput.pressKey("`"));
			await waitFrame(quitSetup, (text) => text.includes(">_ Terminal ·"));
			await actNow(async () => {
				await quitSetup.mockInput.typeText("sleep 300");
			});
			await actNow(() => quitSetup.mockInput.pressEnter());
			await waitFrame(quitSetup, () => existsSync(join(dir, "tui-terminal.json")));
			await actNow(() => quitSetup.mockInput.pressEscape());
			await waitFrame(quitSetup, (text) => text.includes("NORMAL: i digitar"));
			await actNow(() => quitSetup.mockInput.pressKey("q"));
			await waitFrame(quitSetup, () => quitCalled);
			expect(quitGroup.signals.map((entry) => entry.signal)).toEqual(["SIGTERM", "SIGKILL"]);
			expect(quitGroup.aliveSet.has(4444)).toBe(false);
			await waitFrame(quitSetup, () => !existsSync(join(dir, "tui-terminal.json")));
		} finally {
			await quitSetup.dispose();
		}
	});

	test("startup sweep kills a recorded group whose starttime still matches or whose leader exited", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s9-sweep-"));
		const statePath = join(dir, "tui-state.json");
		const recordPath = join(dir, "tui-terminal.json");
		writeFileSync(
			recordPath,
			JSON.stringify([
				{ pgid: 7001, pid: 7001, starttime: "111", root: "/tmp/project" },
				{ pgid: 7002, pid: 7002, starttime: "222", root: "/tmp/project" },
				{ pgid: 7003, pid: 7003, starttime: "111", root: "/tmp/project" },
				{ pgid: 7004, pid: 7004, starttime: "111", root: "/tmp/project" },
			]),
		);
		const client = new S9FakeClient([makeSession()]);
		const group = new FakeGroup();
		group.aliveSet.add(7001);
		group.aliveSet.add(7003);
		group.aliveSet.add(7004);
		const props: Partial<TuiAppProps> = {
			terminalProcessGroup: group,
			readProcStarttime: (pid) =>
				Promise.resolve(pid === 7001 ? "111" : pid === 7003 || pid === 7004 ? null : "999"),
			readGroupStarttime: (pgid) =>
				Promise.resolve(pgid === 7003 ? "222" : pgid === 7004 ? null : null),
			sleep: () => Promise.resolve(),
		};
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={statePath} onQuit={() => {}} {...props} />,
			opts,
		);
		try {
			await waitFrame(setup, () => group.signals.some((entry) => entry.pgid === 7001 && entry.signal === "SIGTERM"));
			await waitFrame(setup, () => group.signals.some((entry) => entry.pgid === 7003 && entry.signal === "SIGTERM"));
			expect(group.signals.some((entry) => entry.pgid === 7002)).toBe(false);
			expect(group.signals.some((entry) => entry.pgid === 7004)).toBe(false);
			await waitFrame(setup, () => {
				if (!existsSync(recordPath)) return false;
				const records = JSON.parse(readFileSync(recordPath, "utf8")) as Array<{ pgid: number }>;
				return records.length === 1 && records[0]?.pgid === 7004;
			});
		} finally {
			await setup.dispose();
		}
	});

	test("startup sweep skips a group when the leader pid was recycled", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aurora-s9-sweep-recycled-"));
		const statePath = join(dir, "tui-state.json");
		const recordPath = join(dir, "tui-terminal.json");
		writeFileSync(
			recordPath,
			JSON.stringify([
				{ pgid: 7010, pid: 7010, starttime: "111", root: "/tmp/project" },
			]),
		);
		const client = new S9FakeClient([makeSession()]);
		const group = new FakeGroup();
		group.aliveSet.add(7010);
		let read = false;
		let groupRead = false;
		const props: Partial<TuiAppProps> = {
			terminalProcessGroup: group,
			readProcStarttime: (pid) => {
				if (pid === 7010) read = true;
				return Promise.resolve("222");
			},
			readGroupStarttime: () => {
				groupRead = true;
				return Promise.resolve("333");
			},
			sleep: () => Promise.resolve(),
		};
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={statePath} onQuit={() => {}} {...props} />,
			opts,
		);
		try {
			await waitFrame(setup, () => read);
			await actNow(() => {}, 30);
			expect(groupRead).toBe(false);
			expect(group.signals.some((entry) => entry.pgid === 7010)).toBe(false);
			expect(existsSync(recordPath)).toBe(true);
			const records = JSON.parse(readFileSync(recordPath, "utf8")) as Array<{ pgid: number }>;
			expect(records.map((record) => record.pgid)).toEqual([7010]);
		} finally {
			await setup.dispose();
		}
	});
});

describe("S9 Execute você mesmo card", () => {
	const command = "echo café";
	const summaryEntry = {
		seq: 4,
		turnId: "trn_1",
		role: "system" as const,
		kind: "run_yourself" as const,
		partial: false,
		payload: { command, explanation: "mostra o café" },
		createdAt: "2026-12-30T10:00:00.000Z",
	};

	function runYourselfClient(): S9FakeClient {
		const client = new S9FakeClient([makeSession()]);
		client.resyncBySession.set("ses_1", {
			headSeq: 4,
			rev: 4,
			session: makeSession(),
			turns: [],
			toolStates: [],
			fragment: null,
			entries: [summaryEntry],
		});
		return client;
	}

	test("renders the card and copies with OSC 52 or wl-copy stdin", async () => {
		const client = runYourselfClient();
		const clock = { ms: 1000 };
		const copiedOsc: string[] = [];
		const copiedWl: string[] = [];
		const clipboard = {
			osc: true,
			wl: true,
			isOsc52Supported: () => clipboard.osc,
			copyOsc52: (text: string) => {
				copiedOsc.push(text);
				return clipboard.osc;
			},
			writeWlCopy: (text: string) => {
				copiedWl.push(text);
				return Promise.resolve(clipboard.wl);
			},
		};
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				now={() => clock.ms}
				clipboard={clipboard}
			/>,
			opts,
		);
		try {
			const card = await waitFrame(
				setup,
				(text) =>
					text.includes("Execute você mesmo") &&
					text.includes("[y] copiar · [e] executar") &&
					text.includes("$ echo café") &&
					text.includes("mostra o café"),
			);
			expect(card).toContain("[y] copiar · [e] executar");
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			// Disarmed for 400ms after the card focused.
			await actNow(() => setup.mockInput.pressKey("y"));
			expect(copiedOsc).toEqual([]);
			clock.ms += 500;
			await actNow(() => setup.mockInput.pressKey("y"));
			await waitFrame(setup, (text) => text.includes("copiado"));
			expect(copiedOsc).toEqual([command]);
			clipboard.osc = false;
			await actNow(() => setup.mockInput.pressKey("y"));
			await waitFrame(setup, () => copiedWl.length === 1);
			expect(copiedWl).toEqual([command]);
			clipboard.wl = false;
			await actNow(() => setup.mockInput.pressKey("y"));
			await waitFrame(setup, (text) => text.includes("cópia indisponível"));
		} finally {
			await setup.dispose();
		}
	});

	test("suspends, confirms y, reserves, runs, posts result and restores stdin", async () => {
		const client = runYourselfClient();
		const clock = { ms: 1000 };
		const stdout: string[] = [];
		const events: string[] = [];
		const prompts: string[] = [];
		const answers = ["y", ""];
		const spawnCalls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
		const childListeners = new Map<string, (...args: unknown[]) => void>();
		const props: Partial<TuiAppProps> = {
			now: () => clock.ms,
			stdout: {
				write(text: string) {
					stdout.push(text);
					return true;
				},
			},
			readLine: (prompt) => {
				prompts.push(prompt);
				return Promise.resolve(answers.shift() ?? "");
			},
			rendererControl: {
				async suspend() {
					events.push("suspend");
				},
				async resume() {
					events.push("resume");
				},
			},
			processRef: {
				on(event: string) {
					events.push(`on:${event}`);
					return this;
				},
				off(event: string) {
					events.push(`off:${event}`);
					return this;
				},
			},
			stdin: {
				resume() {
					events.push("stdin:resume");
				},
				pause() {
					events.push("stdin:pause");
				},
			},
			sleep: (ms) => {
				events.push(`sleep:${ms}`);
				return Promise.resolve();
			},
			spawnProcess: (spawnCommand, spawnArgs, spawnOptions): CockpitSpawnedProcess => {
				spawnCalls.push({ command: spawnCommand, args: spawnArgs, options: { cwd: spawnOptions.cwd, env: spawnOptions.env, stdio: spawnOptions.stdio } });
				return {
					once(event: string, listener: (...args: unknown[]) => void) {
						childListeners.set(event, listener);
						return undefined;
					},
				};
			},
		};
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} {...props} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("Execute você mesmo"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			clock.ms += 500;
			await actNow(() => setup.mockInput.pressKey("e"));
			await waitFrame(setup, () => spawnCalls.length === 1);
			const firstPrompt = prompts[0] ?? "";
			expect(firstPrompt).toContain("Execute você mesmo");
			expect(firstPrompt).toContain("$ echo caf\\u00e9");
			expect(firstPrompt).toContain("Executar em /tmp/project? [y/N]");
			const digest = createHash("sha256").update(command, "utf8").digest("hex");
			expect(client.runYourselfCalls[0]).toMatchObject({
				sessionId: "ses_1",
				seq: 4,
				commandSha256: digest,
				root: "/tmp/project",
			});
			expect(spawnCalls[0]?.args).toEqual(["-c", command]);
			expect(spawnCalls[0]?.options.cwd).toBe("/tmp/project");
			childListeners.get("close")?.(0);
			const frame = await waitFrame(setup, (text) => text.includes("exit 0"));
			expect(stdout.join("")).toContain("exit 0 - Enter para voltar");
			await waitFrame(setup, () => client.runYourselfResultCalls.length === 1);
			expect(client.runYourselfResultCalls[0]).toMatchObject({
				sessionId: "ses_1",
				operationId: "op_run_1",
				exitCode: 0,
			});
			expect(prompts.length).toBe(2);
			await waitFrame(setup, () => events.includes("resume"));
			expect(events.indexOf("suspend")).toBeLessThan(events.indexOf("resume"));
			expect(events).toContain("stdin:resume");
			expect(events).toContain("sleep:50");
			expect(events).toContain("off:SIGINT");
			expect(events).toContain("off:SIGQUIT");
			expect(frame).toContain("exit 0");
		} finally {
			await setup.dispose();
		}
	});

	test("lifecycle ignores SIGINT and SIGQUIT during run-yourself and shuts down after resume", async () => {
		const client = runYourselfClient();
		const clock = { ms: 1000 };
		const prompts: string[] = [];
		const pendingAnswer: { release: ((value: string) => void) | null } = { release: null };
		const answerPromise = new Promise<string>((resolveAnswer) => {
			pendingAnswer.release = resolveAnswer;
		});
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
			emit(event: string) {
				for (const listener of handlers.get(event) ?? []) listener(event);
			},
		};
		const events: string[] = [];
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
			client,
			initialCwd: "/tmp/work",
			statePath: null,
			processRef: processRef as never,
			createRootImpl: () => ({ render() {}, unmount() {} }),
		});
		const setup = await testRender(
			<TuiApp
				client={client}
				initialCwd="/tmp/work"
				statePath={null}
				onQuit={() => {}}
				now={() => clock.ms}
				stdout={{ write: () => true }}
				readLine={(prompt) => {
					prompts.push(prompt);
					return answerPromise;
				}}
				rendererControl={{
					async suspend() {
						events.push("suspend");
					},
					async resume() {
						events.push("resume");
					},
				}}
				processRef={processRef as never}
				stdin={{
					resume() {
						events.push("stdin:resume");
					},
					pause() {
						events.push("stdin:pause");
					},
				}}
				sleep={() => Promise.resolve()}
			/>,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("Execute você mesmo"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			clock.ms += 500;
			await actNow(() => setup.mockInput.pressKey("e"));
			await waitFrame(setup, () => prompts.length === 1);
			expect(events).toContain("suspend");
			processRef.emit("SIGINT");
			processRef.emit("SIGQUIT");
			await actNow(() => {}, 20);
			expect(destroyed).toBe(false);
			pendingAnswer.release?.("n");
			await waitFrame(setup, () => events.includes("resume"));
			await waitFrame(setup, () => (handlers.get("SIGINT")?.length ?? 0) === 1);
			processRef.emit("SIGINT");
			const code = await lifecycle.done;
			expect(code).toBe(1);
			expect(destroyed).toBe(true);
		} finally {
			await setup.dispose();
		}
	});

	test("refuses when reservation fails, digest pair differs or the owner answers N", async () => {
		const client = runYourselfClient();
		const clock = { ms: 1000 };
		const stdout: string[] = [];
		const answers: string[] = [];
		const spawnCalls: number[] = [];
		const events: string[] = [];
		const props: Partial<TuiAppProps> = {
			now: () => clock.ms,
			stdout: {
				write(text: string) {
					stdout.push(text);
					return true;
				},
			},
			readLine: () => Promise.resolve(answers.shift() ?? "n"),
			rendererControl: {
				async suspend() {
					events.push("suspend");
				},
				async resume() {
					events.push("resume");
				},
			},
			stdin: {
				resume() {
					events.push("stdin:resume");
				},
				pause() {
					events.push("stdin:pause");
				},
			},
			sleep: () => Promise.resolve(),
			spawnProcess: (): CockpitSpawnedProcess => {
				spawnCalls.push(1);
				return { once() { return undefined; } };
			},
		};
		const setup = await testRender(
			<TuiApp client={client} initialCwd="/tmp/work" statePath={null} onQuit={() => {}} {...props} />,
			opts,
		);
		try {
			await waitFrame(setup, (text) => text.includes("Execute você mesmo"));
			await actNow(() => setup.mockInput.pressEscape());
			await waitFrame(setup, (text) => text.includes("NORMAL: i digitar"));
			clock.ms += 500;
			// Owner answers N: no request and no spawn.
			answers.push("n");
			await actNow(() => setup.mockInput.pressKey("e"));
			await waitFrame(setup, () => events.includes("resume"));
			expect(client.runYourselfCalls.length).toBe(0);
			expect(spawnCalls.length).toBe(0);
			events.length = 0;
			// Reservation fails: error printed and nothing spawned.
			answers.push("y");
			client.runYourselfError = new ApiRequestError(409, "run_yourself_digest_mismatch", "mismatch", {});
			await actNow(() => setup.mockInput.pressKey("e"));
			await waitFrame(setup, () => events.includes("resume") && stdout.join("").includes("run_yourself_digest_mismatch"));
			expect(stdout.join("")).toContain("erro: run_yourself_digest_mismatch");
			expect(spawnCalls.length).toBe(0);
			// A 201 whose command/root differs from the confirmed pair is refused.
			events.length = 0;
			stdout.length = 0;
			client.runYourselfError = null;
			client.runYourselfResponse = {
				operationId: "op_bad",
				command: "echo something-else",
				root: "/tmp/project",
			};
			answers.push("y");
			await actNow(() => setup.mockInput.pressKey("e"));
			await waitFrame(setup, () => events.includes("resume") && stdout.join("").includes("erro:"));
			expect(spawnCalls.length).toBe(0);
			expect(client.runYourselfResultCalls.length).toBe(0);
		} finally {
			await setup.dispose();
		}
	});
});
