// external: daemon HTTP and SSE streams, terminal keyboard/paste/resize, and tui-state.json
import {
	accessSync,
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	realpathSync,
	statSync,
} from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useKeyboard, usePaste, useRenderer, useTerminalDimensions } from "@opentui/react";
import type { TextareaRenderable } from "@opentui/core";
import {
	sanitizeDisplay,
	chordFromKeyEvent,
	layoutFor,
	nextAttention,
	rankPaletteItems,
	resolveKeymap,
	KEYBIND_SCOPES,
	type KeybindMap,
	type KeybindScope,
} from "@aurora/domain";
import type {
	BackgroundSetting,
	ConfigView,
	Entry,
	Session,
	ThemeName,
	Turn,
} from "@aurora/contracts";
import {
	ApiRequestError,
	createHttpAuroraClient,
	requestId,
	type AuroraClient,
} from "../../../shared/api";
import { readUiState, writeUiState, type StoredUiState } from "../../../shared/state-file";
import { suspendShellSignals } from "../../../shared/shell-signal-guard";
import type { CockpitController, CockpitState, CockpitOverlay, PaletteItem } from "./types";
import type { FocusPane, RightTab, ShellMode } from "./types-enums";
import {
	TERMINAL_CHIPS,
	TerminalOutputBuffer,
	defaultReadGroupStarttime,
	defaultReadProcStarttime,
	defaultTerminalProcessGroup,
	escapeNonAsciiCommand,
	registerTerminalGroupKiller,
	readTerminalRecords,
	terminalLineFits,
	terminalPasteText,
	terminalRecordsPath,
	writeTerminalRecords,
	type TerminalChildProcess,
	type TerminalProcessGroup,
	type TerminalRecord,
} from "./terminal";

export type ReconnectTarget = {
	readonly baseUrl: string;
	readonly token: string;
	readonly instanceId?: string | null;
};

export type CockpitSpawnedProcess = {
	readonly once: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

export type CockpitOptions = {
	readonly client: AuroraClient;
	readonly initialCwd: string;
	readonly statePath: string | null;
	readonly initialState?: StoredUiState;
	readonly onQuit: () => void;
	readonly onError?: (error: unknown) => void;
	readonly writeState?: (path: string, state: StoredUiState) => void;
	readonly now?: () => number;
	readonly initialInstanceId?: string | null;
	readonly rediscover?: () => Promise<ReconnectTarget | null>;
	readonly createClient?: (target: ReconnectTarget) => AuroraClient;
	readonly spawnProcess?: (
		command: string,
		args: readonly string[],
		options: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: "inherit";
		},
	) => CockpitSpawnedProcess;
	readonly rendererControl?: {
		readonly suspend: () => Promise<void>;
		readonly resume: () => Promise<void>;
	};
	readonly processRef?: {
		readonly on: (event: string, listener: () => void) => unknown;
		readonly off: (event: string, listener: () => void) => unknown;
	};
	readonly sleep?: (ms: number) => Promise<void>;
	readonly env?: Record<string, string | undefined>;
	readonly stdin?: { readonly resume: () => void; readonly pause: () => void };
	readonly spawnTerminalProcess?: (
		command: string,
		args: readonly string[],
		options: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: readonly ["ignore", "pipe", "pipe"];
			readonly detached: true;
		},
	) => TerminalChildProcess;
	readonly terminalProcessGroup?: TerminalProcessGroup;
	readonly readProcStarttime?: (pid: number) => Promise<string | null> | string | null;
	readonly readGroupStarttime?: (pgid: number) => Promise<string | null> | string | null;
	readonly clipboard?: {
		readonly isOsc52Supported: () => boolean;
		readonly copyOsc52: (text: string) => boolean;
		readonly writeWlCopy: (text: string) => Promise<boolean>;
	};
	readonly stdout?: { write(text: string): unknown };
	readonly readLine?: (promptText: string) => Promise<string>;
};

function defaultReadLine(): Promise<string> {
	return new Promise((resolveLine) => {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		let settled = false;
		const finish = (value: string): void => {
			if (settled) return;
			settled = true;
			rl.close();
			resolveLine(value);
		};
		rl.once("line", (line) => finish(line));
		rl.once("close", () => finish(""));
	});
}

function formatRetrySeconds(ms: number): string {
	const seconds = ms / 1000;
	if (Number.isInteger(seconds)) return String(seconds);
	return String(seconds).replace(/0+$/, "").replace(/\.$/, "");
}

function configBannerOf(config: ConfigView | null): string | null {
	if (config === null) return null;
	const first = config.errors[0];
	if (first === undefined || first.code !== "config_invalid") return null;
	return formatConfigError(config);
}

function singleLineText(text: string): string {
	let output = "";
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if (code < 0x20 || code === 0x7f) {
			output += " ";
		} else {
			output += character;
		}
	}
	return output;
}

function keyCharOf(key: {
	readonly name: string;
	readonly sequence?: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
}): string | null {
	if (key.ctrl === true || key.meta === true) return null;
	if (key.name === "space") return " ";
	if (key.sequence !== undefined && key.sequence !== "") {
		const chars = Array.from(key.sequence);
		const first = chars[0];
		if (chars.length === 1 && first !== undefined) {
			const code = first.codePointAt(0) ?? 0;
			if (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f)) {
				return first;
			}
		}
	}
	if (key.name.length === 1 && /[!-~]/.test(key.name)) {
		return key.name;
	}
	return null;
}

type FilesScope = "projects_root" | "project" | "session";

type FilesTarget = { readonly scope: FilesScope; readonly id: string | null };

function contextFilesTarget(state: CockpitState): FilesTarget {
	const active = state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
	if (state.centerTab === "board") {
		const filter = state.stored.boardFilter;
		return filter === null
			? { scope: "projects_root", id: null }
			: { scope: "project", id: filter };
	}
	if (active !== null && active.projectId !== null) {
		return { scope: "session", id: active.id };
	}
	return { scope: "projects_root", id: null };
}

function sortApprovals(approvals: readonly CockpitState["approvals"][number][]): CockpitState["approvals"] {
	return [...approvals].toSorted((left, right) => {
		if (left.createdAt === right.createdAt) return left.id.localeCompare(right.id);
		return left.createdAt < right.createdAt ? -1 : 1;
	});
}

function errorCodeOf(error: unknown): string {
	if (error instanceof ApiRequestError) {
		return error.code;
	}
	if (error instanceof Error) {
		return error.message === "" ? "error" : error.message;
	}
	return "error";
}

function firstOpenSession(sessions: readonly Session[], preferredId: string | null): Session | null {
	const open = sessions.filter((session) => session.status === "open");
	if (preferredId !== null) {
		const preferred = open.find((session) => session.id === preferredId);
		if (preferred !== undefined) {
			return preferred;
		}
	}
	const sorted = [...open].toSorted((left, right) => {
		if (left.lastActiveAt === right.lastActiveAt) {
			return left.id.localeCompare(right.id);
		}
		return left.lastActiveAt < right.lastActiveAt ? 1 : -1;
	});
	return sorted[0] ?? null;
}

function actionsForKeymap(keymap: KeybindMap, scope: KeybindScope, chord: string): string[] {
	const actions: string[] = [];
	const entries = keymap[scope];
	if (entries === undefined) {
		return actions;
	}
	for (const [action, chords] of Object.entries(entries)) {
		if (chords.includes(chord)) {
			actions.push(action);
		}
	}
	return actions;
}

function replaceEntry(entries: readonly Entry[], entry: Entry): readonly Entry[] {
	const filtered = entries.filter((candidate) => candidate.seq !== entry.seq);
	const next = [...filtered, entry].toSorted((left, right) => left.seq - right.seq);
	return next;
}

function replaceSession(sessions: readonly Session[], session: Session): readonly Session[] {
	const found = sessions.some((candidate) => candidate.id === session.id);
	if (!found) {
		return [...sessions, session];
	}
	return sessions.map((candidate) => (candidate.id === session.id ? session : candidate));
}

function replaceTurn(turns: readonly Turn[], turn: Turn): readonly Turn[] {
	const filtered = turns.filter((candidate) => candidate.id !== turn.id);
	return [...filtered, turn].toSorted((left, right) => {
		if (left.createdAt === right.createdAt) return left.id.localeCompare(right.id);
		return left.createdAt < right.createdAt ? -1 : 1;
	});
}

function joinPath(left: string, right: string): string {
	return left.endsWith("/") ? `${left}${right}` : `${left}/${right}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function latestCardSeq(entries: readonly Entry[]): number | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry === undefined) continue;
		if (entry.kind === "diff_card" || entry.kind === "run_yourself") return entry.seq;
	}
	return null;
}

function handoffSummaryOf(
	entries: readonly Entry[],
	fromSessionId: string | null,
): string | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry === undefined || entry.kind !== "notice") continue;
		if (!isRecord(entry.payload)) continue;
		const payload = entry.payload as Record<string, unknown>;
		if (payload.code !== "handoff_summary") continue;
		if (
			fromSessionId !== null &&
			typeof payload.fromSessionId === "string" &&
			payload.fromSessionId !== fromSessionId
		) {
			continue;
		}
		const summary = typeof payload.summary === "string" ? payload.summary : null;
		if (summary !== null) return summary;
	}
	return null;
}

function handoffDraftText(title: string, summary: string, draft: string): string {
	const header = `Contexto da sessão anterior (${title}):\n${summary}`;
	return draft === "" ? header : `${header}\n${draft}`;
}

const INSERT_ACTIONS: ReadonlySet<string> = new Set([
	"send",
	"newline",
	"steer",
	"abort",
	"select_model",
	"command_bar",
	"toggle_terminal",
]);

export function useCockpit(options: CockpitOptions): CockpitController {
	const { onQuit } = options;
	const onError = options.onError;
	const initialCwd = options.initialCwd;
	const statePath = options.statePath;
	const writeState = options.writeState;
	const rediscover = options.rediscover;
	const spawnProcess =
		options.spawnProcess ??
		((command: string, args: readonly string[], spawnOptions: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: "inherit";
		}) =>
			nodeSpawn(command, [...args], {
				cwd: spawnOptions.cwd,
				env: spawnOptions.env as NodeJS.ProcessEnv,
				stdio: spawnOptions.stdio,
			}) as unknown as CockpitSpawnedProcess);
	const processRef = options.processRef ?? process;
	const sleepImpl =
		options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
	const envRef = options.env ?? process.env;
	const stdinRef = options.stdin ?? process.stdin;
	const createClient =
		options.createClient ??
		((target: ReconnectTarget) =>
			createHttpAuroraClient({ baseUrl: target.baseUrl, token: target.token }));
	const nowRef = useRef(options.now ?? (() => Date.now()));
	const now = nowRef.current;
	const dimensions = useTerminalDimensions();
	const defaultRenderer = useRenderer();
	const rendererControl =
		options.rendererControl ??
		({
			suspend: () => defaultRenderer.suspend(),
			resume: () => defaultRenderer.resume(),
		});
	const spawnTerminalProcess =
		options.spawnTerminalProcess ??
		((command: string, args: readonly string[], spawnOptions: {
			readonly cwd: string;
			readonly env: Record<string, string | undefined>;
			readonly stdio: readonly ["ignore", "pipe", "pipe"];
			readonly detached: true;
		}) =>
			nodeSpawn(command, [...args], {
				cwd: spawnOptions.cwd,
				env: spawnOptions.env as NodeJS.ProcessEnv,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			}) as unknown as TerminalChildProcess);
	const terminalProcessGroupRef = useRef<TerminalProcessGroup>(
		options.terminalProcessGroup ?? defaultTerminalProcessGroup(),
	);
	const terminalProcessGroup = terminalProcessGroupRef.current;
	const readProcStarttimeImpl =
		options.readProcStarttime ?? ((pid: number) => defaultReadProcStarttime(pid));
	const readGroupStarttimeImpl =
		options.readGroupStarttime ?? ((pgid: number) => defaultReadGroupStarttime(pgid));
	const stdoutRef = options.stdout ?? process.stdout;
	const readLineImpl = options.readLine ?? (() => defaultReadLine());
	const clipboardBackend = options.clipboard ?? {
		isOsc52Supported: () =>
			typeof (defaultRenderer as unknown as { isOsc52Supported?: () => boolean })
				.isOsc52Supported === "function" &&
			(defaultRenderer as unknown as { isOsc52Supported: () => boolean }).isOsc52Supported(),
		copyOsc52: (text: string) =>
			typeof (defaultRenderer as unknown as { copyToClipboardOSC52?: (value: string) => boolean })
				.copyToClipboardOSC52 === "function" &&
			(defaultRenderer as unknown as { copyToClipboardOSC52: (value: string) => boolean })
				.copyToClipboardOSC52(text),
		writeWlCopy: (text: string) =>
			new Promise<boolean>((resolveCopy) => {
				try {
					const child = nodeSpawn("wl-copy", [], {
						stdio: ["pipe", "ignore", "ignore"],
						detached: true,
					});
					let settled = false;
					const finish = (ok: boolean): void => {
						if (settled) return;
						settled = true;
						resolveCopy(ok);
					};
					child.once("error", () => finish(false));
					child.once("exit", (code) => finish(code === 0));
					try {
						child.stdin?.end(text);
					} catch {
						finish(false);
					}
					const timer = setTimeout(() => finish(false), 1000);
					timer.unref?.();
				} catch {
					resolveCopy(false);
				}
			}),
	};
	const composerRef = useRef<TextareaRenderable | null>(null);
	const clientRef = useRef<AuroraClient>(options.client);
	const [clientEpoch, setClientEpoch] = useState(0);
	const client = clientRef.current;
	const initialStored = options.initialState ?? (statePath === null ? readUiState("") : readUiState(statePath));
	const [state, setState] = useState<CockpitState>(() => ({
		booted: false,
		config: null,
		sessions: [],
		projects: [],
		approvals: [],
		activeSessionId: null,
		activeProjectId: null,
		entries: [],
		turns: [],
		fragment: null,
		mode: "INSERT",
		focus: "chat",
		centerTab: initialStored.center.tab,
		rightTab: initialStored.right.tab,
		stored: initialStored,
		draft: "",
		composerRevision: 0,
		overlay: { kind: "none" },
		form: { kind: "none" },
		confirm: { kind: "none" },
		statusMessage: null,
		banner: null,
		connectionBanner: null,
		connected: true,
		leftDrawerOpen: false,
		rightDrawerOpen: false,
		rootLabel: null,
		rootPath: null,
		rootKind: null,
		rootScope: null,
		rootId: null,
		recentFiles: [],
		skills: [],
		files: {
			root: null,
			scope: null,
			id: null,
			path: "",
			entries: [],
			truncated: false,
			selected: 0,
			loading: false,
			error: null,
		},
		diff: {
			files: [],
			unifiedDiff: "",
			truncated: false,
			worktreePath: null,
			selected: 0,
			loading: false,
			error: null,
		},
		expandedDiffSeqs: [],
		editor: {
			path: "",
			text: "",
			size: 0,
			binary: false,
			contentOmitted: null,
			truncated: false,
			loading: false,
			error: null,
			scroll: 0,
		},
		editorScope: null,
		editorId: null,
		focusedCardSeq: null,
		handoffSwitch: null,
		terminal: {
			open: false,
			input: "",
			lines: [],
			omittedBytes: 0,
			running: false,
			leaderExited: false,
			status: null,
			unavailable: null,
			rootPath: null,
			rootLabel: null,
		},
		turnSettleVersion: 0,
		focusedApprovalId: null,
		approvalNotice: null,
		noteField: null,
		instanceId: options.initialInstanceId ?? null,
		daemonVersion: 2,
		lastSeq: 0,
		sessionListVersion: 0,
		now: now(),
	}));
	const stateRef = useRef(state);
	stateRef.current = state;
	const quitRef = useRef(false);
	const abortControllerRef = useRef<AbortController | null>(null);
	const approvalControllerRef = useRef<AbortController | null>(null);
	const daemonControllerRef = useRef<AbortController | null>(null);
	const configOkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const reconnectAttemptRef = useRef(0);
	const reconnectStoppedRef = useRef(false);
	const instanceIdRef = useRef<string | null>(options.initialInstanceId ?? null);
	const bootedRef = useRef(false);
	const attemptReconnectRef = useRef<() => Promise<void>>(async () => {});
	const approvalArmAtRef = useRef(0);
	const lastResolveAtRef = useRef(0);
	const focusBeforeApprovalRef = useRef<FocusPane>("chat");
	const pendingHandoffRef = useRef<{
		readonly requestId: string;
		readonly sessionId: string;
		readonly fromTitle: string;
		readonly draft: string;
	} | null>(null);
	const focusedCardArmAtRef = useRef(0);
	const terminalBufferRef = useRef(new TerminalOutputBuffer());
	const terminalChildRef = useRef<{
		readonly child: TerminalChildProcess;
		readonly pgid: number;
		readonly generation: number;
		readonly root: string;
	} | null>(null);
	const terminalGenRef = useRef(0);
	const terminalFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const terminalPendingBytesRef = useRef(0);
	const terminalPausedRef = useRef(false);
	const terminalChipIndexRef = useRef(0);
	const terminalRecordPathRef = useRef<string | null>(
		statePath === null ? null : terminalRecordsPath(statePath),
	);
	const runYourselfBusyRef = useRef(false);
	const editorDepsRef = useRef({
		spawnProcess,
		processRef,
		sleepImpl,
		env: envRef,
		stdin: stdinRef,
		rendererControl,
	});
	editorDepsRef.current = {
		spawnProcess,
		processRef,
		sleepImpl,
		env: envRef,
		stdin: stdinRef,
		rendererControl,
	};
	const filesContextRef = useRef("");
	const patch = useCallback((updater: (current: CockpitState) => CockpitState) => {
		setState((current) => updater(current));
	}, []);

	const showConfigOk = useCallback(() => {
		if (configOkTimerRef.current !== null) {
			clearTimeout(configOkTimerRef.current);
		}
		patch((current) => ({ ...current, statusMessage: "config: ok" }));
		configOkTimerRef.current = setTimeout(() => {
			configOkTimerRef.current = null;
			patch((current) =>
				current.statusMessage === "config: ok" ? { ...current, statusMessage: null } : current,
			);
		}, 3000);
	}, [patch]);

	const setStored = useCallback(
		(updater: (stored: StoredUiState) => StoredUiState) => {
			setState((current) => {
				const stored = updater(current.stored);
				return {
					...current,
					stored,
					centerTab: stored.center.tab,
					rightTab: stored.right.tab,
				};
			});
		},
		[],
	);

	const applySessionEvent = useCallback(
		(sessionId: string, event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			const data = event.data;
			if (event.event === "resync" && isRecord(data)) {
				const session = isRecord(data.session) ? (data.session as unknown as Session) : null;
				const entries = Array.isArray(data.entries) ? (data.entries as Entry[]) : [];
				const turns = Array.isArray(data.turns) ? (data.turns as Turn[]) : [];
				const fragmentValue = isRecord(data.fragment)
					? {
							turnId: typeof data.fragment.turnId === "string" ? data.fragment.turnId : "",
							text: typeof data.fragment.text === "string" ? data.fragment.text : "",
						}
					: null;
				focusedCardArmAtRef.current = now() + 400;
				setState((current) => {
					const switchState = current.handoffSwitch;
					let nextDraft = current.draft;
					let nextComposerRevision = current.composerRevision;
					let nextHandoffSwitch = current.handoffSwitch;
					if (switchState !== null && switchState.newSessionId === sessionId) {
						const summary = handoffSummaryOf(entries, switchState.fromSessionId);
						if (summary !== null) {
							nextDraft = handoffDraftText(
								switchState.fromTitle,
								summary,
								switchState.draft,
							);
							nextComposerRevision = current.composerRevision + 1;
							nextHandoffSwitch = null;
						}
					}
					return {
						...current,
						sessions: session === null ? current.sessions : replaceSession(current.sessions, session),
						entries: [...entries].toSorted((left, right) => left.seq - right.seq),
						turns,
						fragment: fragmentValue,
						lastSeq:
							typeof data.headSeq === "number" && Number.isFinite(data.headSeq)
								? data.headSeq
								: current.lastSeq,
						activeSessionId: current.activeSessionId === sessionId ? sessionId : current.activeSessionId,
						focusedCardSeq: latestCardSeq(entries),
						draft: nextDraft,
						composerRevision: nextComposerRevision,
						handoffSwitch: nextHandoffSwitch,
					};
				});
				return;
			}
			if (event.event === "entry" && isRecord(data)) {
				const entry = data as unknown as Entry;
				const payload = (isRecord(entry.payload) ? entry.payload : {}) as Record<string, unknown>;
				const pending = pendingHandoffRef.current;
				const activeNow = stateRef.current;
				if (
					entry.kind === "notice" &&
					payload.code === "handoff_to" &&
					event.replay !== true &&
					pending !== null &&
					payload.requestId === pending.requestId &&
					pending.sessionId === sessionId &&
					activeNow.activeSessionId === sessionId &&
					typeof payload.sessionId === "string" &&
					payload.sessionId !== ""
				) {
					const newSessionId = payload.sessionId;
					const unsentDraft = composerRef.current?.plainText ?? activeNow.draft;
					pendingHandoffRef.current = null;
					setState((current) => ({
						...current,
						activeSessionId: newSessionId,
						activeProjectId:
							current.sessions.find((candidate) => candidate.id === sessionId)?.projectId ??
							current.activeProjectId,
						entries: [],
						turns: [],
						fragment: null,
						lastSeq: 0,
						centerTab: "chat",
						focus: "chat",
						mode: "INSERT",
						overlay: { kind: "none" },
						focusedCardSeq: null,
						handoffSwitch: {
							requestId: pending.requestId,
							fromSessionId: sessionId,
							fromTitle: pending.fromTitle,
							newSessionId,
							draft: unsentDraft,
						},
						stored: {
							...current.stored,
							activeSessionId: newSessionId,
							center: { ...current.stored.center, tab: "chat" },
						},
					}));
					void clientRef.current
						.getSessions()
						.then((sessions) => {
							setState((current) => ({
								...current,
								sessions: sessions.some((candidate) => candidate.id === current.activeSessionId)
									? sessions
									: current.sessions,
								activeProjectId:
									sessions.find((candidate) => candidate.id === current.activeSessionId)
										?.projectId ?? current.activeProjectId,
							}));
							return undefined;
						})
						.catch(() => undefined);
					return;
				}
				focusedCardArmAtRef.current = now() + 400;
				setState((current) => {
					const nextFragment =
						current.fragment !== null &&
						entry.turnId === current.fragment.turnId &&
						entry.role === "assistant" &&
						entry.kind === "message" &&
						!entry.partial
							? null
							: current.fragment;
					let next = {
						...current,
						entries: replaceEntry(current.entries, entry),
						fragment: nextFragment,
						lastSeq: Math.max(current.lastSeq, entry.seq),
					};
					if (entry.kind === "diff_card" || entry.kind === "run_yourself") {
						next = { ...next, focusedCardSeq: entry.seq };
					}
					const switchState = current.handoffSwitch;
					if (
						entry.kind === "notice" &&
						payload.code === "handoff_summary" &&
						switchState !== null &&
						switchState.newSessionId === sessionId &&
						(typeof payload.fromSessionId !== "string" ||
							payload.fromSessionId === switchState.fromSessionId) &&
						typeof payload.summary === "string"
					) {
						next = {
							...next,
							draft: handoffDraftText(
								switchState.fromTitle,
								payload.summary,
								switchState.draft,
							),
							composerRevision: current.composerRevision + 1,
							handoffSwitch: null,
						};
					}
					return next;
				});
				return;
			}
			if (event.event === "fragment" && isRecord(data)) {
				const turnId = typeof data.turnId === "string" ? data.turnId : "";
				const text = typeof data.text === "string" ? data.text : "";
				setState((current) => ({ ...current, fragment: { turnId, text } }));
				return;
			}
			if (event.event === "turn" && isRecord(data)) {
				const turn = data as unknown as Turn;
				setState((current) => {
					const terminal =
						turn.status === "confirmed" || turn.status === "interrupted" || turn.status === "refused";
					const clearFragment =
						current.fragment !== null && current.fragment.turnId === turn.id && terminal;
					return {
						...current,
						turns: replaceTurn(current.turns, turn),
						fragment: clearFragment ? null : current.fragment,
						...(terminal ? { turnSettleVersion: current.turnSettleVersion + 1 } : {}),
						sessions: current.sessions.map((session) =>
							session.id === turn.sessionId && terminal
								? { ...session, activeTurnId: session.activeTurnId === turn.id ? null : session.activeTurnId }
								: session,
						),
					};
				});
				return;
			}
			if (event.event === "error" && isRecord(data)) {
				const code = typeof data.code === "string" ? sanitizeDisplay(data.code) : "error";
				patch((current) => ({ ...current, statusMessage: code }));
			}
		},
		[patch],
	);

	const applyDaemonEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			const data = event.data;
			if (event.event === "snapshot" && isRecord(data)) {
				const config = isRecord(data.config) ? (data.config as unknown as ConfigView) : null;
				const sessions = Array.isArray(data.sessions) ? (data.sessions as Session[]) : [];
				setState((current) => {
					const activeId =
						current.activeSessionId !== null &&
						sessions.some((session) => session.id === current.activeSessionId)
							? current.activeSessionId
							: (firstOpenSession(sessions, current.stored.activeSessionId)?.id ?? null);
					const activeChanged = activeId !== current.activeSessionId;
					const nextActive = sessions.find((session) => session.id === activeId) ?? null;
					return {
						...current,
						config: config ?? current.config,
						sessions,
						activeSessionId: activeId,
						activeProjectId: activeChanged
							? (nextActive?.projectId ?? null)
							: current.activeProjectId,
						connected: true,
						connectionBanner: null,
						banner: config !== null ? configBannerOf(config) : current.banner,
						...(activeChanged ? { entries: [], turns: [], fragment: null, lastSeq: 0 } : {}),
					};
				});
				return;
			}
			if (event.event === "config" && isRecord(data)) {
				const config = data as unknown as ConfigView;
				if (config.errors.length === 0) {
					showConfigOk();
				}
				setState((current) => ({
					...current,
					config,
					banner: configBannerOf(config),
				}));
				return;
			}
			if (event.event === "session" && isRecord(data)) {
				const session = data as unknown as Session;
				setState((current) => ({
					...current,
					sessions: replaceSession(current.sessions, session),
					sessionListVersion: current.sessionListVersion + 1,
				}));
			}
		},
		[showConfigOk],
	);

	const applyApprovalEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			const data = event.data;
			if (event.event === "snapshot" && isRecord(data)) {
				const approvals = Array.isArray(data.approvals) ? data.approvals : [];
				setState((current) => ({
					...current,
					approvals: sortApprovals(approvals as CockpitState["approvals"]),
				}));
				return;
			}
			if (event.event === "approval_created" && isRecord(data)) {
				setState((current) => {
					const id = typeof data.id === "string" ? data.id : "";
					if (current.approvals.some((approval) => approval.id === id)) {
						return current;
					}
					return {
						...current,
						approvals: sortApprovals([
							...current.approvals,
							data as unknown as CockpitState["approvals"][number],
						]),
					};
				});
				return;
			}
			if (event.event === "approval_resolved" && isRecord(data)) {
				const id = typeof data.id === "string" ? data.id : "";
				setState((current) => {
					const remaining = current.approvals.filter((approval) => approval.id !== id);
					const focusedRemoved = current.focusedApprovalId === id;
					let focusedApprovalId = current.focusedApprovalId;
					let focus = current.focus;
					if (focusedRemoved) {
						const remainingSorted = sortApprovals(remaining);
						const next = remainingSorted[0] ?? null;
						focusedApprovalId = next?.id ?? null;
					}
					if (remaining.length === 0 && focus === "needs") {
						focus = focusBeforeApprovalRef.current;
						focusedApprovalId = null;
					}
					return {
						...current,
						approvals: remaining,
						focusedApprovalId,
						focus,
						noteField: current.noteField?.approvalId === id ? null : current.noteField,
						approvalNotice: current.approvalNotice?.approvalId === id ? null : current.approvalNotice,
					};
				});
			}
		},
		[],
	);

	const handleSessionEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			const sessionId = stateRef.current.activeSessionId;
			if (sessionId !== null) {
				applySessionEvent(sessionId, event);
			}
		},
		[applySessionEvent],
	);

	const handleDaemonEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			applyDaemonEvent(event);
		},
		[applyDaemonEvent],
	);

	const handleApprovalEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => {
			applyApprovalEvent(event);
		},
		[applyApprovalEvent],
	);


	const loadInitial = useCallback(async (activeClient: AuroraClient): Promise<void> => {
		const [health, config, sessions, projects, approvals] = await Promise.all([
			activeClient.getHealth().catch(() => null),
			activeClient.getConfig(),
			activeClient.getSessions(),
			activeClient.getProjects(),
			activeClient.getApprovals().catch(() => ({ approvals: [], pendingCount: 0, rev: 0 })),
		]);
		if (health !== null) {
			instanceIdRef.current = health.instanceId;
		}
		const stored = stateRef.current.stored;
		const active = firstOpenSession(sessions, stored.activeSessionId);
		bootedRef.current = true;
		setState((current) => ({
			...current,
			booted: true,
			config,
			sessions,
			projects,
			approvals: approvals.approvals,
			activeSessionId: active?.id ?? null,
			activeProjectId: active?.projectId ?? null,
			entries: [],
			turns: [],
			fragment: null,
			lastSeq: 0,
			mode: "INSERT",
			focus: "chat",
			banner: configBannerOf(config),
			connectionBanner: null,
			connected: true,
			instanceId: instanceIdRef.current,
			daemonVersion: health?.protocolVersion ?? current.daemonVersion,
			stored: { ...current.stored, activeSessionId: active?.id ?? null },
		}));
	}, []);

	const scheduleReconnect = useCallback(() => {
		if (quitRef.current || reconnectStoppedRef.current) return;
		if (reconnectTimerRef.current !== null) return;
		const delays = [250, 500, 1000, 2000, 4000, 8000];
		const index = Math.min(reconnectAttemptRef.current, delays.length - 1);
		const delay = delays[index] ?? 8000;
		reconnectAttemptRef.current = Math.min(index + 1, delays.length - 1);
		setState((current) => ({
			...current,
			connected: false,
			connectionBanner: `daemon desconectado - reconectando em ${formatRetrySeconds(delay)}s`,
		}));
		reconnectTimerRef.current = setTimeout(() => {
			reconnectTimerRef.current = null;
			void attemptReconnectRef.current();
		}, delay);
	}, []);

	const handleDisconnect = useCallback(() => {
		if (quitRef.current || reconnectStoppedRef.current) return;
		abortControllerRef.current?.abort();
		approvalControllerRef.current?.abort();
		daemonControllerRef.current?.abort();
		scheduleReconnect();
	}, [scheduleReconnect]);

	const attemptReconnect = useCallback(async (): Promise<void> => {
		if (quitRef.current || reconnectStoppedRef.current) return;
		let target: ReconnectTarget | null = null;
		try {
			target = rediscover === undefined ? null : await rediscover();
		} catch {
			target = null;
		}
		if (target === null) {
			scheduleReconnect();
			return;
		}
		let nextClient: AuroraClient;
		try {
			nextClient = createClient(target);
		} catch {
			scheduleReconnect();
			return;
		}
		try {
			const health = await nextClient.getHealth();
			if (health.protocolVersion !== 2) {
				reconnectStoppedRef.current = true;
				setState((current) => ({
					...current,
					connected: false,
					connectionBanner: `daemon protocolo ${health.protocolVersion}; pare com aurora daemon stop (recusa com turnos ativos)`,
				}));
				return;
			}
			const previousInstance = instanceIdRef.current;
			const instanceChanged =
				previousInstance !== null && previousInstance !== health.instanceId;
			const wasBooted = bootedRef.current;
			instanceIdRef.current = health.instanceId;
			clientRef.current = nextClient;
			reconnectAttemptRef.current = 0;
			setState((current) => ({
				...current,
				connected: true,
				connectionBanner: null,
				daemonVersion: health.protocolVersion,
				instanceId: health.instanceId,
			}));
			setClientEpoch((value) => value + 1);
			if (!wasBooted) {
				await loadInitial(nextClient);
				return;
			}
			if (instanceChanged || previousInstance === null) {
				const [sessions, approvals] = await Promise.all([
					nextClient.getSessions(),
					nextClient.getApprovals().catch(() => ({ approvals: [], pendingCount: 0, rev: 0 })),
				]);
				if (clientRef.current === nextClient) {
					setState((current) => {
						const active =
							sessions.find((session) => session.id === current.activeSessionId) ??
							firstOpenSession(sessions, current.stored.activeSessionId);
						return {
							...current,
							sessions,
							approvals: approvals.approvals,
							activeSessionId: active?.id ?? null,
							activeProjectId: active?.projectId ?? null,
						};
					});
				}
			}
		} catch (error) {
			onError?.(error);
			scheduleReconnect();
		}
	}, [createClient, loadInitial, onError, rediscover, scheduleReconnect]);

	attemptReconnectRef.current = attemptReconnect;

	useEffect(() => {
		if (bootedRef.current) return;
		let cancelled = false;
		const run = async (): Promise<void> => {
			try {
				await loadInitial(clientRef.current);
			} catch (error) {
				if (cancelled) return;
				onError?.(error);
				scheduleReconnect();
			}
		};
		void run();
		return () => {
			cancelled = true;
		};
	}, [loadInitial, onError, scheduleReconnect]);

	useEffect(() => {
		const activeId = state.activeSessionId;
		abortControllerRef.current?.abort();
		if (activeId === null) {
			return;
		}
		const controller = new AbortController();
		abortControllerRef.current = controller;
		const activeClient = client;
		const after = stateRef.current.lastSeq > 0 ? stateRef.current.lastSeq : null;
		const run = async (): Promise<void> => {
			try {
				await activeClient.openSessionEvents(
					activeId,
					after,
					(event) => {
						if (!controller.signal.aborted) {
							applySessionEvent(activeId, event);
						}
					},
					controller.signal,
				);
				if (!controller.signal.aborted) {
					handleDisconnect();
				}
			} catch (error) {
				if (!controller.signal.aborted) {
					onError?.(error);
					handleDisconnect();
				}
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, clientEpoch, state.activeSessionId, applySessionEvent, handleDisconnect, onError]);

	useEffect(() => {
		const controller = new AbortController();
		approvalControllerRef.current = controller;
		const activeClient = client;
		const run = async (): Promise<void> => {
			try {
				await activeClient.openApprovalEvents(
					(event) => {
						if (!controller.signal.aborted) applyApprovalEvent(event);
					},
					controller.signal,
				);
				if (!controller.signal.aborted) handleDisconnect();
			} catch (error) {
				if (!controller.signal.aborted) {
					onError?.(error);
					handleDisconnect();
				}
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, clientEpoch, applyApprovalEvent, handleDisconnect, onError]);

	useEffect(() => {
		if (!state.booted) {
			return;
		}
		const controller = new AbortController();
		daemonControllerRef.current = controller;
		const activeClient = client;
		const run = async (): Promise<void> => {
			try {
				await activeClient.openDaemonEvents(
					(event) => {
						if (!controller.signal.aborted) applyDaemonEvent(event);
					},
					controller.signal,
				);
				if (!controller.signal.aborted) handleDisconnect();
			} catch (error) {
				if (!controller.signal.aborted) {
					onError?.(error);
					handleDisconnect();
				}
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, clientEpoch, state.booted, applyDaemonEvent, handleDisconnect, onError]);

	useEffect(() => {
		if (!state.booted || statePath === null) {
			return;
		}
		const path = statePath;
		const stored: StoredUiState = {
			...state.stored,
			activeSessionId: state.activeSessionId,
			center: {
				...state.stored.center,
				tab: state.centerTab,
				editorPath: state.stored.center.editorPath,
			},
			right: {
				...state.stored.right,
				tab: state.rightTab,
			},
		};
		const writer = writeState ?? writeUiState;
		const timer = setTimeout(() => {
			try {
				writer(path, stored);
			} catch (error) {
				onError?.(error);
			}
		}, 120);
		return () => {
			clearTimeout(timer);
		};
	}, [
		state.booted,
		state.stored,
		state.activeSessionId,
		state.centerTab,
		state.rightTab,
		statePath,
		writeState,
		onError,
	]);

	useEffect(() => {
		return () => {
			if (configOkTimerRef.current !== null) {
				clearTimeout(configOkTimerRef.current);
				configOkTimerRef.current = null;
			}
			if (reconnectTimerRef.current !== null) {
				clearTimeout(reconnectTimerRef.current);
				reconnectTimerRef.current = null;
			}
			abortControllerRef.current?.abort();
			approvalControllerRef.current?.abort();
			daemonControllerRef.current?.abort();
		};
	}, []);

	const activeSessionForRoot = state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
	const boardFilterState = state.stored.boardFilter;

	useEffect(() => {
		let cancelled = false;
		const boardActive = state.centerTab === "board";
		const projectId = boardActive
			? boardFilterState
			: (activeSessionForRoot?.projectId ?? null);
		let scope: "projects_root" | "project" | "session";
		let id: string | undefined;
		if (boardActive) {
			if (projectId === null) {
				scope = "projects_root";
			} else {
				scope = "project";
				id = projectId;
			}
		} else if (activeSessionForRoot !== null && activeSessionForRoot.projectId !== null) {
			scope = "session";
			id = activeSessionForRoot.id;
		} else {
			scope = "projects_root";
		}
		const run = async (): Promise<void> => {
			try {
				const files = await client.getFiles({ scope, id, path: "" });
				if (cancelled) return;
				setState((current) => ({
					...current,
					rootLabel: files.root.label,
					rootPath: files.root.path,
					rootKind: files.root.kind,
					rootScope: scope,
					rootId: id ?? null,
				}));
			} catch {
				if (cancelled) return;
				setState((current) => ({
					...current,
					rootLabel: null,
					rootPath: null,
					rootKind: null,
					rootScope: scope,
					rootId: id ?? null,
				}));
			}
		};
		void run();
		return () => {
			cancelled = true;
		};
	}, [
		client,
		state.activeSessionId,
		activeSessionForRoot?.projectId,
		state.centerTab,
		boardFilterState,
		state.turnSettleVersion,
		state.sessionListVersion,
	]);

	const paletteScopeKey =
		state.overlay.kind === "palette" ? state.overlay.scopeIndex : -1;
	useEffect(() => {
		if (paletteScopeKey !== 0 && paletteScopeKey !== 6) {
			return;
		}
		let cancelled = false;
		const current = stateRef.current;
		const active = current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		const boardActive = current.centerTab === "board";
		const projectId = boardActive ? current.stored.boardFilter : (active?.projectId ?? null);
		let scope: "projects_root" | "project" | "session";
		let id: string | undefined;
		if (boardActive) {
			if (projectId === null) {
				scope = "projects_root";
			} else {
				scope = "project";
				id = projectId;
			}
		} else if (active !== null && active.projectId !== null) {
			scope = "session";
			id = active.id;
		} else {
			scope = "projects_root";
		}
		const run = async (): Promise<void> => {
			try {
				const listing = await client.getFiles({ scope, id, path: ".agents/skills" });
				if (cancelled) return;
				const skills: Array<{ name: string; path: string }> = [];
				for (const entry of listing.entries) {
					const skillPath =
						entry.kind === "dir"
							? `.agents/skills/${entry.name}/SKILL.md`
							: `.agents/skills/${entry.name}`;
					try {
						const content = await client.getFilesContent({ scope, id, path: skillPath });
						if (cancelled) return;
						const match = /^name:\s*(.+)$/m.exec(content.text);
						const name = match?.[1]?.trim() ?? entry.name;
						skills.push({ name, path: skillPath });
					} catch {
						// A directory without a readable SKILL.md is not a skill.
					}
				}
				if (!cancelled) {
					setState((prev) => ({ ...prev, skills }));
				}
			} catch {
				if (!cancelled) {
					setState((prev) => ({ ...prev, skills: [] }));
				}
			}
		};
		void run();
		return () => {
			cancelled = true;
		};
	}, [
		client,
		paletteScopeKey,
		state.activeSessionId,
		state.activeProjectId,
		state.stored.boardFilter,
		state.centerTab,
		state.sessionListVersion,
	]);

	const focusedApproval = state.approvals.find(
		(approval) => approval.id === state.focusedApprovalId,
	) ?? null;
	const focusedApprovalSignature =
		focusedApproval === null
			? ""
			: `${focusedApproval.id}:${focusedApproval.rev}:${focusedApproval.digest}:${focusedApproval.title}:${focusedApproval.preview}:${focusedApproval.prompt}`;
	useEffect(() => {
		approvalArmAtRef.current = now() + 400;
	}, [focusedApprovalSignature, now]);

	const keymap = useMemo<KeybindMap>(() => {
		const fallback = resolveKeymap();
		if (state.config === null) {
			return fallback;
		}
		const configured = state.config.keymap as unknown as Partial<KeybindMap>;
		const merged = {} as KeybindMap;
		for (const scope of KEYBIND_SCOPES) {
			merged[scope] = { ...fallback[scope], ...configured[scope] };
		}
		return merged;
	}, [state.config]);

	const setStatusMessage = useCallback(
		(message: string | null) => {
			patch((current) => ({ ...current, statusMessage: message }));
		},
		[patch],
	);

	const updateTerminal = useCallback(
		(partial: Partial<CockpitState["terminal"]>) => {
			setState((current) => ({
				...current,
				terminal: { ...current.terminal, ...partial },
			}));
		},
		[],
	);

	const clearTerminalRecord = useCallback(() => {
		const recordPath = terminalRecordPathRef.current;
		if (recordPath !== null) {
			writeTerminalRecords(recordPath, []);
		}
	}, []);

	const flushTerminalNow = useCallback(() => {
		if (terminalFlushTimerRef.current !== null) {
			clearTimeout(terminalFlushTimerRef.current);
			terminalFlushTimerRef.current = null;
		}
		const snapshot = terminalBufferRef.current.snapshot();
		terminalPendingBytesRef.current = 0;
		if (terminalPausedRef.current) {
			terminalPausedRef.current = false;
			const child = terminalChildRef.current?.child ?? null;
			child?.stdout?.resume();
			child?.stderr?.resume();
		}
		setState((current) => ({
			...current,
			terminal: {
				...current.terminal,
				lines: snapshot.lines,
				omittedBytes: snapshot.omittedBytes,
			},
		}));
	}, []);

	const scheduleTerminalFlush = useCallback(() => {
		if (terminalFlushTimerRef.current !== null) return;
		terminalFlushTimerRef.current = setTimeout(() => {
			terminalFlushTimerRef.current = null;
			flushTerminalNow();
		}, 50);
	}, [flushTerminalNow]);

	const appendTerminalLine = useCallback(
		(line: string) => {
			terminalBufferRef.current.appendLine(line);
			scheduleTerminalFlush();
		},
		[scheduleTerminalFlush],
	);

	const finishTerminalGroup = useCallback(
		(generation: number) => {
			if (terminalChildRef.current?.generation !== generation) return;
			terminalChildRef.current = null;
			terminalPendingBytesRef.current = 0;
			terminalPausedRef.current = false;
			clearTerminalRecord();
			updateTerminal({ running: false });
		},
		[clearTerminalRecord, updateTerminal],
	);

	const terminateTerminalGroup = useCallback(
		async (generation: number, pgid: number) => {
			if (!terminalProcessGroup.alive(pgid)) {
				finishTerminalGroup(generation);
				return;
			}
			terminalProcessGroup.signal(pgid, "SIGTERM");
			await sleepImpl(2000);
			let attempts = 0;
			while (terminalProcessGroup.alive(pgid) && attempts < 100) {
				terminalProcessGroup.signal(pgid, "SIGKILL");
				attempts += 1;
				await sleepImpl(50);
			}
			finishTerminalGroup(generation);
		},
		[finishTerminalGroup, sleepImpl, terminalProcessGroup],
	);

	const killAllTerminalGroups = useCallback(() => {
		const active = terminalChildRef.current;
		if (active !== null) {
			terminalProcessGroup.signal(active.pgid, "SIGTERM");
			terminalProcessGroup.signal(active.pgid, "SIGKILL");
			terminalChildRef.current = null;
		}
		if (terminalFlushTimerRef.current !== null) {
			clearTimeout(terminalFlushTimerRef.current);
			terminalFlushTimerRef.current = null;
		}
		clearTerminalRecord();
	}, [clearTerminalRecord, terminalProcessGroup]);

	const resolveTerminalRoot = useCallback(async (): Promise<
		| { readonly ok: true; readonly rootPath: string; readonly rootLabel: string }
		| { readonly ok: false; readonly message: string }
	> => {
		const current = stateRef.current;
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		const boardActive = current.centerTab === "board";
		if (!boardActive && active !== null) {
			if (active.worktree !== null && active.worktree.state !== "leased") {
				return {
					ok: false,
					message: `worktree indisponível (${active.worktree.state})`,
				};
			}
			try {
				const response = await client.getSessionRoot(active.id);
				return { ok: true, rootPath: response.root.path, rootLabel: response.root.label };
			} catch (error) {
				const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
				const stateValue =
					active.worktree !== null && active.worktree.state !== "leased"
						? active.worktree.state
						: code === "worktree_lost"
							? "lost"
							: code;
				return { ok: false, message: `worktree indisponível (${stateValue})` };
			}
		}
		const scope: FilesScope =
			boardActive && current.stored.boardFilter !== null ? "project" : "projects_root";
		const id = scope === "project" ? (current.stored.boardFilter ?? undefined) : undefined;
		try {
			const response = await client.getFiles({
				scope,
				...(id === undefined ? {} : { id }),
				path: "",
			});
			return { ok: true, rootPath: response.root.path, rootLabel: response.root.label };
		} catch (error) {
			const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
			return { ok: false, message: `worktree indisponível (${code})` };
		}
	}, [client]);

	const refreshTerminalRoot = useCallback(() => {
		void resolveTerminalRoot().then((result) => {
			setState((current) => {
				if (!current.terminal.open) return current;
				if (result.ok) {
					return {
						...current,
						terminal: {
							...current.terminal,
							rootPath: result.rootPath,
							rootLabel: result.rootLabel,
							unavailable: null,
						},
					};
				}
				return {
					...current,
					terminal: { ...current.terminal, unavailable: result.message },
				};
			});
			return undefined;
		});
	}, [resolveTerminalRoot]);

	const toggleTerminal = useCallback(() => {
		const current = stateRef.current;
		if (current.terminal.open && current.focus === "terminal") {
			setState((prev) => ({
				...prev,
				terminal: { ...prev.terminal, open: false },
				focus: "chat",
				mode: "NORMAL",
			}));
			return;
		}
		if (current.terminal.open) {
			setState((prev) => ({
				...prev,
				focus: "terminal",
				mode: "TERM",
				overlay: { kind: "none" },
			}));
			refreshTerminalRoot();
			return;
		}
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		let rootPath = current.terminal.rootPath ?? current.rootPath;
		let rootLabel = current.terminal.rootLabel ?? current.rootLabel;
		let unavailable: string | null = null;
		if (active !== null && active.worktree !== null) {
			rootPath = active.worktree.path;
			rootLabel = active.worktree.label;
			if (active.worktree.state !== "leased") {
				unavailable = `worktree indisponível (${active.worktree.state})`;
			}
		} else if (active !== null && active.projectId === null) {
			rootPath = active.cwd;
		}
		setState((prev) => ({
			...prev,
			terminal: {
				...prev.terminal,
				open: true,
				rootPath,
				rootLabel,
				unavailable,
			},
			focus: "terminal",
			mode: "TERM",
			overlay: { kind: "none" },
		}));
		refreshTerminalRoot();
	}, [refreshTerminalRoot]);

	const submitTerminal = useCallback(async () => {
		const current = stateRef.current;
		const line = current.terminal.input;
		if (line.trim() === "") return;
		const activeChild = terminalChildRef.current;
		if (activeChild !== null && terminalProcessGroup.alive(activeChild.pgid)) {
			updateTerminal({ status: "ocupado" });
			return;
		}
		const editorOpen = current.stored.center.editorPath !== null;
		const splitOpen = editorOpen && dimensions.width >= 120;
		const layout = layoutFor(dimensions.width, {
			left: { mode: current.stored.left.mode, width: current.stored.left.width },
			right: { mode: current.stored.right.mode, width: current.stored.right.width },
			center: { tab: current.centerTab },
			editor: { open: editorOpen, splitOpen },
			editorSplitOpen: splitOpen,
			smartZoneCollapsed: current.stored.smartZoneCollapsed,
		});
		const inputWidth = Math.max(8, layout.center.width - 4);
		if (!terminalLineFits(line, inputWidth)) {
			updateTerminal({ status: "linha longa: revise antes de executar" });
			return;
		}
		const resolved = await resolveTerminalRoot();
		if (!resolved.ok) {
			updateTerminal({ status: null, unavailable: resolved.message });
			return;
		}
		const active =
			stateRef.current.sessions.find(
				(session) => session.id === stateRef.current.activeSessionId,
			) ?? null;
		if (
			stateRef.current.centerTab !== "board" &&
			active !== null &&
			active.worktree !== null &&
			active.worktree.state !== "leased"
		) {
			updateTerminal({
				status: null,
				unavailable: `worktree indisponível (${active.worktree.state})`,
			});
			return;
		}
		const shell =
			typeof envRef.SHELL === "string" && envRef.SHELL.trim() !== ""
				? envRef.SHELL
				: "/bin/sh";
		const childEnv: Record<string, string | undefined> = {
			...envRef,
			TERM: "dumb",
			PAGER: "cat",
			GIT_PAGER: "cat",
		};
		terminalBufferRef.current.endCommand();
		terminalBufferRef.current.appendLine(`$ ${line}`);
		updateTerminal({
			input: "",
			status: null,
			unavailable: null,
			running: true,
			leaderExited: false,
			rootPath: resolved.rootPath,
			rootLabel: resolved.rootLabel,
		});
		flushTerminalNow();
		let child: TerminalChildProcess;
		try {
			child = spawnTerminalProcess(shell, ["-c", line], {
				cwd: resolved.rootPath,
				env: childEnv,
				stdio: ["ignore", "pipe", "pipe"],
				detached: true,
			});
		} catch {
			appendTerminalLine("exit 1");
			flushTerminalNow();
			updateTerminal({ running: false, leaderExited: true });
			return;
		}
		const generation = terminalGenRef.current + 1;
		terminalGenRef.current = generation;
		const pid = child.pid;
		const pgid = pid ?? 0;
		terminalChildRef.current = { child, pgid, generation, root: resolved.rootPath };
		terminalPendingBytesRef.current = 0;
		terminalPausedRef.current = false;
		const streams: Array<{
			readonly stream: "stdout" | "stderr";
			readonly readable: TerminalChildProcess["stdout"];
		}> = [
			{ stream: "stdout", readable: child.stdout },
			{ stream: "stderr", readable: child.stderr },
		];
		for (const entry of streams) {
			const readable = entry.readable;
			if (readable === null) continue;
			readable.on("data", (chunk: Uint8Array | string) => {
				if (terminalChildRef.current?.generation !== generation) return;
				terminalBufferRef.current.push(entry.stream, chunk);
				const bytes =
					typeof chunk === "string" ? new TextEncoder().encode(chunk).length : chunk.byteLength;
				terminalPendingBytesRef.current += bytes;
				if (terminalPendingBytesRef.current > 256 * 1024 && !terminalPausedRef.current) {
					terminalPausedRef.current = true;
					for (const streamEntry of streams) {
						streamEntry.readable?.pause();
					}
				}
				scheduleTerminalFlush();
			});
		}
		child.on("exit", (...args: unknown[]) => {
			if (terminalChildRef.current?.generation !== generation) return;
			const rawCode = args[0];
			const rawSignal = args[1];
			const code =
				typeof rawCode === "number" ? rawCode : rawSignal === null || rawSignal === undefined ? 1 : 128;
			appendTerminalLine(`exit ${code}`);
			flushTerminalNow();
			updateTerminal({ leaderExited: true });
		});
		child.on("error", () => {
			if (terminalChildRef.current?.generation !== generation) return;
			appendTerminalLine("exit 1");
			flushTerminalNow();
			updateTerminal({ leaderExited: true });
		});
		if (pid !== undefined && terminalRecordPathRef.current !== null) {
			const recordPath = terminalRecordPathRef.current;
			void Promise.resolve(readProcStarttimeImpl(pid)).then((rawStarttime) => {
				if (terminalChildRef.current?.generation !== generation) return undefined;
				const starttime =
					typeof rawStarttime === "string" && rawStarttime !== "" ? rawStarttime : "0";
				writeTerminalRecords(recordPath, [
					{ pgid, pid, starttime, root: resolved.rootPath },
				]);
				return undefined;
			});
		}
		void (async () => {
			const started = now();
			let timeoutAnnounced = false;
			while (terminalChildRef.current?.generation === generation) {
				const alive = pid !== undefined && terminalProcessGroup.alive(pgid);
				if (!alive) {
					finishTerminalGroup(generation);
					return;
				}
				const timeoutMs =
					(stateRef.current.config?.ui.terminalTimeoutSeconds ?? 600) * 1000;
				if (!timeoutAnnounced && now() - started >= timeoutMs) {
					timeoutAnnounced = true;
					appendTerminalLine("tempo esgotado");
					flushTerminalNow();
					updateTerminal({ status: "tempo esgotado" });
					await terminateTerminalGroup(generation, pgid);
					return;
				}
				await sleepImpl(250);
			}
		})();
	}, [
		appendTerminalLine,
		dimensions.width,
		envRef,
		finishTerminalGroup,
		flushTerminalNow,
		now,
		readProcStarttimeImpl,
		resolveTerminalRoot,
		scheduleTerminalFlush,
		sleepImpl,
		spawnTerminalProcess,
		terminalProcessGroup,
		terminateTerminalGroup,
		updateTerminal,
	]);

	const ctrlCTerminal = useCallback(() => {
		const active = terminalChildRef.current;
		if (active === null) return;
		if (!terminalProcessGroup.alive(active.pgid)) {
			finishTerminalGroup(active.generation);
			return;
		}
		void terminateTerminalGroup(active.generation, active.pgid);
	}, [finishTerminalGroup, terminalProcessGroup, terminateTerminalGroup]);

	const focusedRunYourselfEntry = useCallback((): Entry | null => {
		const current = stateRef.current;
		if (current.focusedCardSeq === null) return null;
		const entry = current.entries.find((candidate) => candidate.seq === current.focusedCardSeq);
		if (entry === undefined || entry.kind !== "run_yourself") return null;
		return entry;
	}, []);

	const copyFocusedRunYourself = useCallback(async () => {
		const entry = focusedRunYourselfEntry();
		if (entry === null || now() < focusedCardArmAtRef.current) return;
		const payload = (isRecord(entry.payload) ? entry.payload : {}) as Record<string, unknown>;
		const command = typeof payload.command === "string" ? payload.command : "";
		if (command === "") return;
		let copied = false;
		try {
			if (clipboardBackend.isOsc52Supported()) {
				copied = clipboardBackend.copyOsc52(command);
			}
			if (!copied) {
				copied = await clipboardBackend.writeWlCopy(command);
			}
		} catch {
			copied = false;
		}
		setStatusMessage(copied ? "copiado" : "cópia indisponível");
	}, [clipboardBackend, focusedRunYourselfEntry, now, setStatusMessage]);

	const runFocusedRunYourself = useCallback(async () => {
		const entry = focusedRunYourselfEntry();
		if (entry === null || now() < focusedCardArmAtRef.current) return;
		if (runYourselfBusyRef.current) return;
		const payload = (isRecord(entry.payload) ? entry.payload : {}) as Record<string, unknown>;
		const command = typeof payload.command === "string" ? payload.command : "";
		if (command === "") return;
		const currentState = stateRef.current;
		const sessionId = currentState.activeSessionId;
		if (sessionId === null) {
			setStatusMessage("nenhuma sessão ativa");
			return;
		}
		runYourselfBusyRef.current = true;
		let suspended = false;
		let handlersInstalled = false;
		let releaseSignalGuard: (() => void) | null = null;
		const noop = (): void => {};
		try {
			let rootPath = "";
			try {
				const response = await client.getSessionRoot(sessionId);
				rootPath = response.root.path;
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
				return;
			}
			const escaped = escapeNonAsciiCommand(command);
			const prompt = `Execute você mesmo\n$ ${escaped}\nExecutar em ${sanitizeDisplay(rootPath)}? [y/N] > `;
			processRef.on("SIGINT", noop);
			processRef.on("SIGQUIT", noop);
			handlersInstalled = true;
			releaseSignalGuard = suspendShellSignals(processRef);
			await rendererControl.suspend();
			suspended = true;
			stdoutRef.write(prompt);
			let answer = "";
			try {
				answer = await readLineImpl(prompt);
			} catch {
				answer = "";
			}
			if (answer.trim().toLowerCase() !== "y") {
				return;
			}
			if (client.runYourself === undefined) {
				stdoutRef.write("erro: run_yourself_unavailable\n");
				setStatusMessage("erro: run_yourself_unavailable");
				return;
			}
			const digest = createHash("sha256").update(command, "utf8").digest("hex");
			let reserved: { readonly operationId: string; readonly command: string; readonly root: string };
			try {
				reserved = await client.runYourself(sessionId, {
					requestId: requestId("ryr"),
					seq: entry.seq,
					commandSha256: digest,
					root: rootPath,
				});
			} catch (error) {
				const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
				stdoutRef.write(`erro: ${sanitizeDisplay(code)}\n`);
				setStatusMessage(`erro: ${sanitizeDisplay(code)}`);
				return;
			}
			if (reserved.command !== command || reserved.root !== rootPath) {
				stdoutRef.write("erro: run_yourself_digest_mismatch\n");
				setStatusMessage("erro: run_yourself_digest_mismatch");
				return;
			}
			const shell =
				typeof envRef.SHELL === "string" && envRef.SHELL.trim() !== ""
					? envRef.SHELL
					: "/bin/sh";
			let exitCode = 1;
			await new Promise<void>((resolveExit) => {
				let settled = false;
				const finish = (code: number): void => {
					if (settled) return;
					settled = true;
					exitCode = code;
					resolveExit();
				};
				try {
					const child = spawnProcess(shell, ["-c", command], {
						cwd: rootPath,
						env: envRef,
						stdio: "inherit",
					});
					child.once("close", (code?: unknown) =>
						finish(typeof code === "number" ? code : 1),
					);
					child.once("exit", (code?: unknown) =>
						finish(typeof code === "number" ? code : 1),
					);
					child.once("error", () => finish(1));
				} catch {
					finish(1);
				}
			});
			stdoutRef.write(`exit ${exitCode} - Enter para voltar\n`);
			try {
				await client.runYourselfResult?.(sessionId, reserved.operationId, { exitCode });
			} catch {
				// A failed result settlement must not trap the terminal.
			}
			try {
				await readLineImpl("");
			} catch {
				// Ignore a cancelled read.
			}
			setStatusMessage(`exit ${exitCode}`);
		} finally {
			if (suspended) {
				try {
					stdinRef.resume();
					await sleepImpl(50);
					stdinRef.pause();
				} catch {
					// Ignore stdin restore errors.
				}
				try {
					await rendererControl.resume();
				} catch {
					// Resume errors must not trap the terminal.
				}
			}
			if (handlersInstalled) {
				processRef.off("SIGINT", noop);
				processRef.off("SIGQUIT", noop);
			}
			releaseSignalGuard?.();
			runYourselfBusyRef.current = false;
		}
	}, [
		client,
		clipboardBackend,
		envRef,
		focusedRunYourselfEntry,
		now,
		processRef,
		readGroupStarttimeImpl,
		readLineImpl,
		rendererControl,
		setStatusMessage,
		sleepImpl,
		spawnProcess,
		stdinRef,
		stdoutRef,
	]);

	useEffect(() => {
		const recordPath = terminalRecordPathRef.current;
		if (recordPath === null) return;
		let cancelled = false;
		const startAtOrAfter = (candidate: string, recorded: string): boolean => {
			try {
				return BigInt(candidate) >= BigInt(recorded);
			} catch {
				return candidate === recorded;
			}
		};
		const sweep = async (): Promise<void> => {
			const records = readTerminalRecords(recordPath);
			if (records.length === 0) return;
			const kept: TerminalRecord[] = [];
			for (const record of records) {
				if (cancelled) return;
				const currentStart = await readProcStarttimeImpl(record.pid);
				let matches = currentStart === record.starttime;
				if (!matches && currentStart === null) {
					const groupStart = await readGroupStarttimeImpl(record.pgid);
					matches =
						groupStart !== null && startAtOrAfter(groupStart, record.starttime);
				}
				if (!matches) {
					if (terminalProcessGroup.alive(record.pgid)) kept.push(record);
					continue;
				}
				terminalProcessGroup.signal(record.pgid, "SIGTERM");
				await sleepImpl(2000);
				let attempts = 0;
				while (terminalProcessGroup.alive(record.pgid) && attempts < 100) {
					terminalProcessGroup.signal(record.pgid, "SIGKILL");
					attempts += 1;
					await sleepImpl(50);
				}
				if (terminalProcessGroup.alive(record.pgid)) kept.push(record);
			}
			if (!cancelled) writeTerminalRecords(recordPath, kept);
		};
		void sweep();
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		const unregister = registerTerminalGroupKiller(killAllTerminalGroups);
		return () => {
			unregister();
			killAllTerminalGroups();
		};
	}, [killAllTerminalGroups]);

	const quit = useCallback(() => {
		if (quitRef.current) {
			return;
		}
		quitRef.current = true;
		if (reconnectTimerRef.current !== null) {
			clearTimeout(reconnectTimerRef.current);
			reconnectTimerRef.current = null;
		}
		abortControllerRef.current?.abort();
		approvalControllerRef.current?.abort();
		daemonControllerRef.current?.abort();
		killAllTerminalGroups();
		onQuit();
	}, [killAllTerminalGroups, onQuit]);

	const submitDraft = useCallback(async () => {
		const current = stateRef.current;
		const content = (composerRef.current?.plainText ?? current.draft).trim();
		if (content === "") {
			return;
		}
		if (!current.connected) {
			setStatusMessage("sem conexão - mensagem não enviada");
			return;
		}
		let sessionId = current.activeSessionId;
		try {
			if (sessionId === null) {
				const created = await client.createSession({ cwd: initialCwd });
				sessionId = created.id;
				setState((prev) => ({
					...prev,
					sessions: replaceSession(prev.sessions, created),
					activeSessionId: created.id,
					activeProjectId: created.projectId,
				}));
			}
			const sentSessionId: string = sessionId;
			const receipt = await client.sendMessage(sentSessionId, {
				requestId: requestId("msg"),
				content,
			});
			setState((prev) => {
				const session = prev.sessions.find((candidate) => candidate.id === sentSessionId);
				const queuedTurn: Turn | null =
					receipt.acceptedStatus === "queued"
						? {
								id: receipt.turnId,
								sessionId: sentSessionId,
								status: "queued",
								modelRef: session?.modelRef ?? "",
								thinkingLevel: session?.thinkingLevel ?? "high",
								providerCalls: 0,
								errorReason: null,
								usage: null,
								rev: 0,
								createdAt: new Date(now()).toISOString(),
								startedAt: null,
								finishedAt: null,
						  }
						: null;
				return {
					...prev,
					activeSessionId: sentSessionId,
					draft: "",
					composerRevision: prev.composerRevision + 1,
					sessions: prev.sessions.map((candidate) =>
						candidate.id === sentSessionId
							? { ...candidate, activeTurnId: candidate.activeTurnId ?? receipt.turnId }
							: candidate,
					),
					turns: queuedTurn === null ? prev.turns : replaceTurn(prev.turns, queuedTurn),
					statusMessage: null,
				};
			});
		} catch (error) {
			const code = sanitizeDisplay(errorCodeOf(error));
			const disconnected = error instanceof ApiRequestError && error.status === 0;
			setState((prev) => ({
				...prev,
				draft: content,
				statusMessage: disconnected ? "sem conexão - mensagem não enviada" : `erro: ${code}`,
			}));
		}
	}, [client, initialCwd, now, setStatusMessage]);

	const steerDraft = useCallback(async () => {
		const current = stateRef.current;
		const content = composerRef.current?.plainText ?? current.draft;
		if (content.trim() === "") {
			return;
		}
		const active = current.sessions.find((session) => session.id === current.activeSessionId);
		if (active === undefined || active.activeTurnId === null) {
			setStatusMessage("nada em execução para direcionar");
			return;
		}
		try {
			await client.sendMessage(active.id, {
				requestId: requestId("str"),
				content,
				mode: "steer",
				turnId: active.activeTurnId,
			});
			setState((prev) => ({
				...prev,
				draft: "",
				composerRevision: prev.composerRevision + 1,
				statusMessage: null,
			}));
		} catch (error) {
			if (error instanceof ApiRequestError && error.code === "turn_not_running") {
				setStatusMessage("nada em execução para direcionar");
				return;
			}
			setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
		}
	}, [client, setStatusMessage]);

	const abortActive = useCallback(async () => {
		const current = stateRef.current;
		const active = current.sessions.find((session) => session.id === current.activeSessionId);
		if (active !== undefined && active.activeTurnId !== null) {
			try {
				await client.abortSession(active.id);
				setState((prev) => ({
					...prev,
					sessions: prev.sessions.map((session) =>
						session.id === active.id ? { ...session, activeTurnId: null } : session,
					),
				}));
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			}
			return;
		}
		setStatusMessage("nada em execução · q sai");
	}, [client, setStatusMessage]);

	const selectSession = useCallback((id: string) => {
		const session = stateRef.current.sessions.find((candidate) => candidate.id === id);
		if (session === undefined) {
			return;
		}
		setState((current) => {
			if (current.activeSessionId === id) {
				return {
					...current,
					activeProjectId: session.projectId,
					centerTab: "chat",
					focus: "chat",
					mode: "INSERT",
					overlay: { kind: "none" },
				};
			}
			return {
				...current,
				activeSessionId: id,
				activeProjectId: session.projectId,
				entries: [],
				turns: [],
				fragment: null,
				lastSeq: 0,
				centerTab: "chat",
				mode: "INSERT",
				focus: "chat",
				overlay: { kind: "none" },
				stored: { ...current.stored, activeSessionId: id },
			};
		});
	}, []);

	const selectProjectContext = useCallback((id: string | null) => {
		setState((current) => ({
			...current,
			activeProjectId: id,
			centerTab: "board",
			focus: "board",
			mode: "NORMAL",
			overlay: { kind: "none" },
			stored: { ...current.stored, boardFilter: id },
		}));
	}, []);

	const setMode = useCallback((mode: ShellMode) => {
		setState((current) => ({ ...current, mode, focus: mode === "INSERT" ? "chat" : current.focus }));
	}, []);

	const setFocus = useCallback((focus: FocusPane) => {
		setState((current) => ({ ...current, focus }));
	}, []);

	const setCenterTab = useCallback(
		(tab: CockpitState["centerTab"]) => {
			setStored((stored) => ({ ...stored, center: { ...stored.center, tab } }));
		},
		[setStored],
	);

	const setRightTab = useCallback(
		(tab: RightTab) => {
			setStored((stored) => ({ ...stored, right: { ...stored.right, tab } }));
		},
		[setStored],
	);

	const cycleLeftSidebar = useCallback(() => {
		if (dimensions.width < 120) {
			setState((current) => ({ ...current, leftDrawerOpen: !current.leftDrawerOpen }));
			return;
		}
		setStored((stored) => {
			const next =
				stored.left.mode === "expanded"
					? "rail"
					: stored.left.mode === "rail"
						? "hidden"
						: "expanded";
			return { ...stored, left: { ...stored.left, mode: next } };
		});
	}, [dimensions.width, setStored]);

	const toggleLeftSidebar = useCallback(() => {
		cycleLeftSidebar();
	}, [cycleLeftSidebar]);

	const toggleRightSidebar = useCallback(() => {
		if (dimensions.width < 120) {
			setState((current) => ({ ...current, rightDrawerOpen: !current.rightDrawerOpen }));
			return;
		}
		setStored((stored) => ({
			...stored,
			right: { ...stored.right, mode: stored.right.mode === "hidden" ? "expanded" : "hidden" },
		}));
	}, [dimensions.width, setStored]);

	const toggleSettle = useCallback(async () => {
		const current = stateRef.current;
		const active = current.sessions.find((session) => session.id === current.activeSessionId);
		if (active === undefined) {
			setStatusMessage("nenhuma sessão ativa");
			return;
		}
		try {
			const updated = await client.updateSession(active.id, { settled: !active.settled });
			setState((prev) => ({
				...prev,
				sessions: replaceSession(prev.sessions, updated),
			}));
		} catch (error) {
			setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
		}
	}, [client, setStatusMessage]);

	const toggleSmartZone = useCallback(() => {
		setStored((stored) => ({
			...stored,
			smartZoneCollapsed: !stored.smartZoneCollapsed,
		}));
	}, [setStored]);

	const triggerHandoff = useCallback(() => {
		const current = stateRef.current;
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		if (active === null) {
			setStatusMessage("nenhuma sessão ativa");
			return;
		}
		if (client.handoffSession === undefined) {
			setStatusMessage("handoff indisponível");
			return;
		}
		const req = requestId("hnd");
		pendingHandoffRef.current = {
			requestId: req,
			sessionId: active.id,
			fromTitle: active.title === "" ? "Nova sessão" : active.title,
			draft: composerRef.current?.plainText ?? current.draft,
		};
		void client
			.handoffSession(active.id, { requestId: req })
			.then(() => {
				setStatusMessage(null);
				return undefined;
			})
			.catch((error: unknown) => {
				pendingHandoffRef.current = null;
				const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
				setStatusMessage(`erro: ${sanitizeDisplay(code)}`);
			});
	}, [client, setStatusMessage]);

	const openModelPicker = useCallback(() => {
		const current = stateRef.current;
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		const thinkingIndex =
			active?.thinkingLevel === "low" ? 0 : active?.thinkingLevel === "medium" ? 1 : 2;
		setState((prev) => ({
			...prev,
			overlay: {
				kind: "model_picker",
				picker: {
					models: [],
					selectedModel: 0,
					selectedThinking: thinkingIndex,
					selectedPermission: active?.permissionMode === "auto" ? "auto" : "ask",
					loading: true,
					error: null,
				},
			},
			statusMessage: null,
		}));
		if (client.getModels === undefined) {
			setState((prev) =>
				prev.overlay.kind !== "model_picker"
					? prev
					: {
							...prev,
							overlay: {
								kind: "model_picker",
								picker: { ...prev.overlay.picker, loading: false, error: "modelos indisponíveis" },
							},
						},
			);
			return;
		}
		void client
			.getModels()
			.then((response) => {
				const models = [...response.models].toSorted(
					(left, right) => Number(right.available) - Number(left.available),
				);
				setState((prev) => {
					if (prev.overlay.kind !== "model_picker") return prev;
					const picker = prev.overlay.picker;
					const foundIndex = models.findIndex((model) => model.ref === active?.modelRef);
					const selectedModel = foundIndex >= 0 ? foundIndex : 0;
					const chosen = models[selectedModel];
					let selectedThinking = picker.selectedThinking;
					if (chosen !== undefined && chosen.thinkingLevels.length > 0) {
						const currentLevel =
							active?.thinkingLevel === "off" ? "high" : active?.thinkingLevel;
						const levelIndex =
							currentLevel === undefined ? -1 : chosen.thinkingLevels.indexOf(currentLevel);
						selectedThinking =
							levelIndex >= 0
								? levelIndex
								: Math.min(picker.selectedThinking, chosen.thinkingLevels.length - 1);
					}
					return {
						...prev,
						overlay: {
							kind: "model_picker",
							picker: { ...picker, models, selectedModel, selectedThinking, loading: false },
						},
					};
				});
				return undefined;
			})
			.catch((error: unknown) => {
				setState((prev) =>
					prev.overlay.kind !== "model_picker"
						? prev
						: {
								...prev,
								overlay: {
									kind: "model_picker",
									picker: {
										...prev.overlay.picker,
										loading: false,
										error: sanitizeDisplay(errorCodeOf(error)),
									},
								},
							},
				);
			});
	}, [client]);

	const settleModelPicker = useCallback(async () => {
		const current = stateRef.current;
		if (current.overlay.kind !== "model_picker") return;
		const picker = current.overlay.picker;
		const model = picker.models[picker.selectedModel];
		if (model === undefined) return;
		const thinkingLevel = model.thinkingLevels[picker.selectedThinking] ?? "high";
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		try {
			if (active !== null) {
				const updated = await client.updateSession(active.id, {
					modelRef: model.ref,
					thinkingLevel,
					permissionMode: picker.selectedPermission,
				});
				setState((prev) => ({
					...prev,
					sessions: replaceSession(prev.sessions, updated),
					overlay: { kind: "none" },
					statusMessage: null,
				}));
				return;
			}
			setState((prev) => ({ ...prev, overlay: { kind: "none" } }));
		} catch (error) {
			const message = sanitizeDisplay(errorCodeOf(error));
			setState((prev) =>
				prev.overlay.kind !== "model_picker"
					? prev
					: {
							...prev,
							overlay: {
								kind: "model_picker",
								picker: { ...prev.overlay.picker, error: message },
							},
						},
			);
		}
	}, [client]);

	const openHandoffLink = useCallback((sessionId: string) => {
		setState((current) => {
			const session = current.sessions.find((candidate) => candidate.id === sessionId);
			const activeProjectId = session?.projectId ?? current.activeProjectId;
			if (current.activeSessionId === sessionId) {
				return {
					...current,
					centerTab: "chat",
					focus: "chat",
					mode: "INSERT",
					stored: {
						...current.stored,
						activeSessionId: sessionId,
						center: { ...current.stored.center, tab: "chat" },
					},
				};
			}
			return {
				...current,
				activeSessionId: sessionId,
				activeProjectId,
				entries: [],
				turns: [],
				fragment: null,
				lastSeq: 0,
				centerTab: "chat",
				focus: "chat",
				mode: "INSERT",
				overlay: { kind: "none" },
				stored: {
					...current.stored,
					activeSessionId: sessionId,
					center: { ...current.stored.center, tab: "chat" },
				},
			};
		});
	}, []);

	const adjustSidebar = useCallback(
		(delta: number) => {
			const current = stateRef.current;
			const cols = dimensions.width;
			const editorOpen =
				current.stored.center.editorPath !== null || current.centerTab === "editor";
			const splitOpen = editorOpen && current.centerTab === "editor";
			const minCenter = splitOpen && cols >= 120 ? 64 : 40;
			const layout = layoutFor(cols, {
				left: { mode: current.stored.left.mode, width: current.stored.left.width },
				right: { mode: current.stored.right.mode, width: current.stored.right.width },
				center: { tab: current.centerTab },
				editor: { open: editorOpen, splitOpen },
				editorSplitOpen: splitOpen,
				smartZoneCollapsed: current.stored.smartZoneCollapsed,
			});
			const leftFocused = current.focus === "sessions" || current.focus === "projects";
			const rightFocused =
				current.focus === "needs" ||
				current.focus === "files" ||
				current.focus === "diff" ||
				current.focus === "limits";
			if (leftFocused && current.stored.left.mode === "expanded" && cols >= 120) {
				const rightWidth = layout.right.mode === "hidden" ? 0 : layout.right.width;
				const maxByCenter = cols - rightWidth - minCenter;
				const wanted = current.stored.left.width + delta;
				const next = Math.min(42, Math.max(18, wanted), maxByCenter);
				if (next >= 18 && next !== current.stored.left.width) {
					setStored((stored) => ({
						...stored,
						left: { ...stored.left, width: next },
					}));
				}
			} else if (rightFocused && current.stored.right.mode !== "hidden" && cols >= 120) {
				const leftWidth = layout.left.mode === "hidden" ? 0 : layout.left.width;
				const maxByCenter = cols - leftWidth - minCenter;
				const wanted = current.stored.right.width + delta;
				const next = Math.min(60, Math.max(28, wanted), maxByCenter);
				if (next >= 28 && next !== current.stored.right.width) {
					setStored((stored) => ({
						...stored,
						right: { ...stored.right, width: next },
					}));
				}
			}
		},
		[dimensions.width, setStored],
	);

	const setLeftWidth = useCallback(
		(width: number) => {
			setStored((stored) => ({
				...stored,
				left: { ...stored.left, width: Math.min(42, Math.max(18, Math.round(width))) },
			}));
		},
		[setStored],
	);

	const setRightWidth = useCallback(
		(width: number) => {
			setStored((stored) => ({
				...stored,
				right: { ...stored.right, width: Math.min(60, Math.max(28, Math.round(width))) },
			}));
		},
		[setStored],
	);

	const openOverlay = useCallback(
		(overlay: CockpitOverlay) => {
			patch((current) => ({ ...current, overlay, statusMessage: null }));
		},
		[patch],
	);

	const closeOverlay = useCallback(() => {
		patch((current) => ({ ...current, overlay: { kind: "none" } }));
	}, [patch]);

	const openPalette = useCallback(() => {
		patch((current) => ({
			...current,
			overlay: { kind: "palette", query: "", scopeIndex: 0, selected: 0 },
			statusMessage: null,
		}));
	}, [patch]);

	const openBoard = useCallback(
		(projectId: string | null) => {
			setState((current) => ({
				...current,
				centerTab: "board",
				focus: "board",
				mode: "NORMAL",
				overlay: { kind: "none" },
				activeProjectId: projectId,
				stored: {
					...current.stored,
					boardFilter: projectId,
					center: { ...current.stored.center, tab: "board" },
				},
			}));
		},
		[],
	);

	const cycleBoardFilter = useCallback(() => {
		setState((current) => {
			const choices: Array<string | null> = [null, ...current.projects.map((project) => project.id)];
			const index = choices.indexOf(current.stored.boardFilter);
			const next = choices[(index + 1) % choices.length] ?? null;
			return {
				...current,
				activeProjectId: next,
				stored: { ...current.stored, boardFilter: next },
			};
		});
	}, []);

	const loadFilesInto = useCallback(
		async (scope: FilesScope, id: string | null, path: string): Promise<void> => {
			setState((prev) => ({
				...prev,
				files: { ...prev.files, loading: true, error: null, scope, id, path },
			}));
			try {
				const res = await client.getFiles({
					scope,
					...(id === null ? {} : { id }),
					path,
				});
				setState((prev) => ({
					...prev,
					files: {
						root: res.root,
						scope,
						id,
						path: res.path,
						entries: res.entries,
						truncated: res.truncated,
						selected: 0,
						loading: false,
						error: null,
					},
				}));
			} catch (error) {
				const code = sanitizeDisplay(errorCodeOf(error));
				setState((prev) => ({
					...prev,
					files: { ...prev.files, loading: false, error: code },
				}));
			}
		},
		[client],
	);

	const activeForFiles =
		state.sessions.find((session) => session.id === state.activeSessionId) ?? null;
	const filesContextKey = `${state.rightTab === "files" ? "open" : "closed"}|${activeForFiles?.id ?? ""}|${activeForFiles?.projectId ?? ""}|${state.centerTab}|${state.stored.boardFilter ?? ""}`;
	useEffect(() => {
		if (state.rightTab !== "files") return;
		if (filesContextRef.current === filesContextKey) return;
		filesContextRef.current = filesContextKey;
		const target = contextFilesTarget(stateRef.current);
		void loadFilesInto(target.scope, target.id, "");
	}, [state.rightTab, filesContextKey, loadFilesInto]);

	const filesMove = useCallback((delta: number) => {
		setState((prev) => {
			const count = prev.files.entries.length;
			if (count === 0) return prev;
			const selected = Math.min(count - 1, Math.max(0, prev.files.selected + delta));
			return { ...prev, files: { ...prev.files, selected } };
		});
	}, []);

	const filesUp = useCallback(() => {
		const files = stateRef.current.files;
		if (files.scope === null) return;
		if (files.path !== "") {
			const parent = files.path.split("/").slice(0, -1).join("/");
			void loadFilesInto(files.scope, files.id, parent);
			return;
		}
		if (files.scope !== "projects_root") {
			void loadFilesInto("projects_root", null, "");
		}
	}, [loadFilesInto]);

	const closeEditor = useCallback(() => {
		setState((prev) => ({
			...prev,
			focus: "chat",
			centerTab: prev.centerTab === "editor" ? "chat" : prev.centerTab,
			editor: {
				path: "",
				text: "",
				size: 0,
				binary: false,
				contentOmitted: null,
				truncated: false,
				loading: false,
				error: null,
				scroll: 0,
			},
			editorScope: null,
			editorId: null,
			stored: {
				...prev.stored,
				center: {
					...prev.stored.center,
					editorPath: null,
					tab: prev.centerTab === "editor" ? "chat" : prev.stored.center.tab,
				},
			},
		}));
	}, []);

	const scrollEditor = useCallback((delta: number, absolute?: number | "bottom") => {
		setState((prev) => {
			const total = prev.editor.text === "" ? 0 : prev.editor.text.split("\n").length - 1;
			const scroll =
				absolute === "bottom"
					? total
					: absolute !== undefined
						? absolute
						: prev.editor.scroll + delta;
			return {
				...prev,
				editor: { ...prev.editor, scroll: Math.max(0, Math.min(total, scroll)) },
			};
		});
	}, []);

	const openEditorFile = useCallback(
		async (path: string, target?: FilesTarget): Promise<void> => {
			const current = stateRef.current;
			const contextTarget = contextFilesTarget(current);
			const scope = target?.scope ?? current.files.scope ?? contextTarget.scope;
			const id =
				target !== undefined
					? target.id
					: current.files.scope !== null
						? current.files.id
						: contextTarget.id;
			const split = dimensions.width >= 120;
			setState((prev) => ({
				...prev,
				mode: "NORMAL",
				focus: "editor",
				centerTab: split ? "chat" : "editor",
				overlay: { kind: "none" },
				recentFiles: [path, ...prev.recentFiles.filter((entry) => entry !== path)].slice(0, 20),
				editorScope: scope,
				editorId: id,
				editor: {
					...prev.editor,
					path,
					text: "",
					size: 0,
					binary: false,
					contentOmitted: null,
					truncated: false,
					loading: true,
					error: null,
					scroll: 0,
				},
				stored: {
					...prev.stored,
					center: {
						...prev.stored.center,
						editorPath: path,
						tab: split ? "chat" : "editor",
					},
				},
			}));
			try {
				const res = await client.getFilesContent({
					scope,
					...(id === null ? {} : { id }),
					path,
				});
				setState((prev) => ({
					...prev,
					editor: {
						path: res.path,
						text: res.text,
						size: res.size,
						binary: res.binary,
						contentOmitted: res.contentOmitted,
						truncated: res.truncated,
						loading: false,
						error: null,
						scroll: 0,
					},
				}));
			} catch (error) {
				const code = sanitizeDisplay(errorCodeOf(error));
				setState((prev) => ({
					...prev,
					editor: { ...prev.editor, loading: false, error: code },
				}));
			}
		},
		[client, dimensions.width],
	);

	const openEditorPath = useCallback(
		(path: string, target?: FilesTarget): void => {
			void openEditorFile(path, target);
		},
		[openEditorFile],
	);

	const loadDiff = useCallback(
		async (sessionId: string): Promise<void> => {
			if (client.getSessionDiff === undefined) {
				setState((prev) => ({
					...prev,
					diff: { ...prev.diff, loading: false, error: "Sem diff: no_git_root" },
				}));
				return;
			}
			setState((prev) => ({
				...prev,
				diff: { ...prev.diff, loading: true },
			}));
			try {
				const response = await client.getSessionDiff(sessionId);
				setState((prev) => ({
					...prev,
					diff: {
						files: response.files,
						unifiedDiff: response.unifiedDiff,
						truncated: response.truncated,
						worktreePath: response.worktreePath,
						selected: Math.min(prev.diff.selected, Math.max(0, response.files.length - 1)),
						loading: false,
						error: null,
					},
				}));
			} catch (error) {
				const reason =
					error instanceof ApiRequestError
						? error.code === "diff_unavailable" && typeof error.body.reason === "string"
							? error.body.reason
							: error.code
						: errorCodeOf(error);
				setState((prev) => ({
					...prev,
					diff: {
						...prev.diff,
						files: [],
						unifiedDiff: "",
						truncated: false,
						loading: false,
						error: `Sem diff: ${sanitizeDisplay(reason)}`,
					},
				}));
			}
		},
		[client],
	);

	const diffMove = useCallback((delta: number) => {
		setState((current) => {
			const count = current.diff.files.length;
			if (count === 0) return current;
			const selected = Math.max(0, Math.min(count - 1, current.diff.selected + delta));
			return { ...current, diff: { ...current.diff, selected } };
		});
	}, []);

	const diffOpenEditor = useCallback(() => {
		const current = stateRef.current;
		const file = current.diff.files[current.diff.selected];
		if (file === undefined || current.activeSessionId === null) return;
		if (file.contentOmitted !== null || file.binary) return;
		void openEditorFile(file.path, { scope: "session", id: current.activeSessionId });
	}, [openEditorFile]);

	const toggleDiffCard = useCallback((seq: number) => {
		setState((current) => ({
			...current,
			expandedDiffSeqs: current.expandedDiffSeqs.includes(seq)
				? current.expandedDiffSeqs.filter((item) => item !== seq)
				: [...current.expandedDiffSeqs, seq],
		}));
	}, []);

	const diffCardVersion = state.entries.reduce(
		(count, entry) => count + (entry.kind === "diff_card" ? 1 : 0),
		0,
	);
	useEffect(() => {
		if (state.activeSessionId === null || state.rightTab !== "diff") return;
		void loadDiff(state.activeSessionId);
	}, [
		client,
		loadDiff,
		state.activeSessionId,
		state.rightTab,
		state.turnSettleVersion,
		diffCardVersion,
	]);

	const filesOpenSelected = useCallback(() => {
		const files = stateRef.current.files;
		const entry = files.entries[files.selected];
		if (entry === undefined || files.scope === null) return;
		const relPath = files.path === "" ? entry.name : `${files.path}/${entry.name}`;
		if (entry.kind === "dir") {
			if (files.scope === "projects_root" && files.root !== null) {
				const fullPath = `${files.root.path}/${files.path === "" ? entry.name : `${files.path}/${entry.name}`}`;
				const project = stateRef.current.projects.find(
					(candidate) => candidate.rootPath === fullPath,
				);
				if (project !== undefined) {
					selectProjectContext(project.id);
					return;
				}
			}
			void loadFilesInto(files.scope, files.id, relPath);
			return;
		}
		void openEditorFile(relPath, { scope: files.scope, id: files.id });
	}, [loadFilesInto, openEditorFile, selectProjectContext]);

	const launchEditor = useCallback(
		async (relPathRaw: string, target?: FilesTarget): Promise<void> => {
			const current = stateRef.current;
			let relPath = relPathRaw;
			if (relPath === "" && current.focus === "editor") {
				relPath = current.editor.path;
			}
			if (relPath === "") return;
			const scope =
				target?.scope ?? current.editorScope ?? current.files.scope ?? "projects_root";
			const id =
				target !== undefined
					? target.id
					: (current.editorId ?? current.files.id ?? null);
			let rootPathRaw = "";
			try {
				if (scope === "session" && id !== null) {
					const response = await client.getSessionRoot(id);
					rootPathRaw = response.root.path;
				} else if (scope === "project" && id !== null) {
					const response = await client.getFiles({ scope: "project", id, path: "" });
					rootPathRaw = response.root.path;
				} else {
					const response = await client.getFiles({ scope: "projects_root", path: "" });
					rootPathRaw = response.root.path;
				}
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
				return;
			}
			let rootReal: string;
			let fileReal: string;
			try {
				rootReal = realpathSync(rootPathRaw);
				const candidate = resolve(rootReal, relPath);
				if (!(candidate === rootReal || candidate.startsWith(`${rootReal}/`))) {
					throw new Error("outside");
				}
				const parentReal = realpathSync(dirname(candidate));
				if (!(parentReal === rootReal || parentReal.startsWith(`${rootReal}/`))) {
					throw new Error("parent_outside");
				}
				const stats = lstatSync(candidate);
				if (!stats.isFile() || stats.isSymbolicLink()) {
					throw new Error("not_regular");
				}
				const opathFd = openSync(candidate, 0x200000 | 0x20000 | 0x80000);
				try {
					const opened = fstatSync(opathFd);
					if (
						!opened.isFile() ||
						opened.ino !== stats.ino ||
						opened.dev !== stats.dev
					) {
						throw new Error("changed");
					}
				} finally {
					closeSync(opathFd);
				}
				fileReal = realpathSync(candidate);
				if (!fileReal.startsWith(`${rootReal}/`)) {
					throw new Error("outside");
				}
				accessSync(fileReal);
			} catch (error) {
				setStatusMessage(
					`erro: ${sanitizeDisplay(
						error instanceof Error && error.message !== ""
							? error.message
							: "editor_file_refused",
					)}`,
				);
				return;
			}
			const deps = editorDepsRef.current;
			const env = deps.env;
			const editorCommand =
				typeof env.EDITOR === "string" && env.EDITOR.trim() !== ""
					? env.EDITOR
					: typeof env.VISUAL === "string" && env.VISUAL.trim() !== ""
						? env.VISUAL
						: "vi";
			const childEnv: Record<string, string | undefined> = {
				...env,
				EDITOR: editorCommand,
			};
			const firstWord = editorCommand.trim().split(/\s+/)[0] ?? "";
			if (
				firstWord === "nvim" &&
				(childEnv.NVIM_APPNAME === undefined || childEnv.NVIM_APPNAME === "")
			) {
				const xdgConfig =
					typeof env.XDG_CONFIG_HOME === "string" && env.XDG_CONFIG_HOME !== ""
						? env.XDG_CONFIG_HOME
						: typeof env.HOME === "string"
							? joinPath(env.HOME, ".config")
							: null;
				if (xdgConfig !== null) {
					try {
						if (statSync(joinPath(xdgConfig, "aurora-nvim")).isDirectory()) {
							childEnv.NVIM_APPNAME = "aurora-nvim";
						}
					} catch {
						// No aurora-nvim profile.
					}
				}
			}
			const noop = (): void => {};
			deps.processRef.on("SIGINT", noop);
			deps.processRef.on("SIGQUIT", noop);
			const releaseSignalGuard = suspendShellSignals(deps.processRef);
			let suspended = false;
			try {
				await deps.rendererControl.suspend();
				suspended = true;
				await new Promise<void>((resolveExit) => {
					let settled = false;
					const finish = (): void => {
						if (settled) return;
						settled = true;
						resolveExit();
					};
					try {
						const child = deps.spawnProcess(
							"/bin/sh",
							["-c", 'exec $EDITOR "$@"', "aurora-editor", "--", fileReal],
							{ cwd: rootReal, env: childEnv, stdio: "inherit" },
						);
						child.once("close", finish);
						child.once("exit", finish);
						child.once("error", finish);
					} catch {
						finish();
					}
				});
				deps.stdin.resume();
				await deps.sleepImpl(50);
				deps.stdin.pause();
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			} finally {
				if (suspended) {
					try {
						await deps.rendererControl.resume();
					} catch {
						// Resume errors must not trap the terminal.
					}
				}
				deps.processRef.off("SIGINT", noop);
				deps.processRef.off("SIGQUIT", noop);
				releaseSignalGuard();
			}
		},
		[client, setStatusMessage],
	);

	const filesOpenInEditor = useCallback(() => {
		const files = stateRef.current.files;
		const entry = files.entries[files.selected];
		if (entry === undefined || entry.kind !== "file" || files.scope === null) return;
		const relPath = files.path === "" ? entry.name : `${files.path}/${entry.name}`;
		void launchEditor(relPath, { scope: files.scope, id: files.id });
	}, [launchEditor]);

	const applyTheme = useCallback(
		async (theme: ThemeName) => {
			const rawMode = stateRef.current.config?.background.mode ?? "theme";
			const backgroundMode: BackgroundSetting =
				rawMode === "off" || rawMode === "theme" || /^#[0-9a-fA-F]{6}$/.test(rawMode)
					? (rawMode as BackgroundSetting)
					: "theme";
			try {
				await client.updateTheme({ theme, backgroundMode });
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			}
		},
		[client, setStatusMessage],
	);

	const openNewSessionForm = useCallback(() => {
		const current = stateRef.current;
		const active =
			current.sessions.find((session) => session.id === current.activeSessionId) ?? null;
		const projectId = current.activeProjectId ?? active?.projectId ?? null;
		setState((prev) => ({
			...prev,
			mode: "NORMAL",
			overlay: { kind: "none" },
			form: {
				kind: "new_session",
				projectId,
				title: "",
				isolated: false,
				field: "title",
				error: null,
			},
		}));
	}, []);

	const openRegisterProjectForm = useCallback(() => {
		setState((prev) => ({
			...prev,
			mode: "NORMAL",
			overlay: { kind: "none" },
			form: {
				kind: "register_project",
				rootPath: initialCwd,
				name: basename(initialCwd),
				field: "name",
				error: null,
			},
		}));
	}, [initialCwd]);

	const submitNewSessionForm = useCallback(async () => {
		const current = stateRef.current;
		if (current.form.kind !== "new_session") return;
		const form = current.form;
		const input: {
			cwd?: string;
			projectId?: string;
			title?: string;
			worktree?: "none" | "isolated";
		} = form.projectId === null ? { cwd: initialCwd } : { projectId: form.projectId };
		if (form.title.trim() !== "") input.title = form.title.trim();
		if (form.isolated) input.worktree = "isolated";
		try {
			const created = await client.createSession(input);
			setState((prev) => ({
				...prev,
				sessions: replaceSession(prev.sessions, created),
				activeSessionId: created.id,
				activeProjectId: created.projectId,
				entries: [],
				turns: [],
				fragment: null,
				lastSeq: 0,
				centerTab: "chat",
				focus: "chat",
				mode: "INSERT",
				form: { kind: "none" },
				stored: {
					...prev.stored,
					activeSessionId: created.id,
					center: { ...prev.stored.center, tab: "chat" },
				},
			}));
		} catch (error) {
			const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
			const diagnostic =
				error instanceof ApiRequestError && typeof error.body.diagnostic === "string"
					? error.body.diagnostic
					: error instanceof ApiRequestError
						? error.message
						: String(error);
			const message =
				code === "invalid_project_path"
					? "caminho não é a raiz de um repositório git"
					: `${code}: ${diagnostic}`;
			setState((prev) => ({
				...prev,
				form: { ...form, error: sanitizeDisplay(message) },
			}));
		}
	}, [client, initialCwd]);

	const submitRegisterProjectForm = useCallback(async () => {
		const current = stateRef.current;
		if (current.form.kind !== "register_project") return;
		const form = current.form;
		try {
			const project = await client.createProject({
				rootPath: form.rootPath.trim(),
				name: form.name.trim(),
			});
			setState((prev) => ({
				...prev,
				projects: [...prev.projects, project],
				form: { kind: "none" },
			}));
		} catch (error) {
			const code = error instanceof ApiRequestError ? error.code : errorCodeOf(error);
			const diagnostic =
				error instanceof ApiRequestError && typeof error.body.diagnostic === "string"
					? error.body.diagnostic
					: error instanceof ApiRequestError
						? error.message
						: String(error);
			const message =
				code === "invalid_project_path"
					? "caminho não é a raiz de um repositório git"
					: `${code}: ${diagnostic}`;
			setState((prev) => ({
				...prev,
				form: { ...form, error: sanitizeDisplay(message) },
			}));
		}
	}, [client]);

	const openRightPane = useCallback(
		(tab: RightTab, focus: FocusPane) => {
			setState((current) => ({
				...current,
				rightTab: tab,
				focus,
				mode: "NORMAL",
				overlay: { kind: "none" },
				...(dimensions.width < 120 ? { rightDrawerOpen: true } : {}),
				stored: {
					...current.stored,
					right: { ...current.stored.right, tab },
				},
			}));
		},
		[dimensions.width],
	);

	const focusApprovals = useCallback(() => {
		const current = stateRef.current;
		if (current.focus !== "needs") {
			focusBeforeApprovalRef.current = current.focus;
		}
		const sorted = sortApprovals(current.approvals);
		const oldest = sorted[0]?.id ?? null;
		approvalArmAtRef.current = now() + 400;
		setState((prev) => ({
			...prev,
			rightTab: "needs",
			focus: "needs",
			mode: "NORMAL",
			overlay: { kind: "none" },
			focusedApprovalId: oldest,
			approvalNotice: null,
			noteField: null,
			...(dimensions.width < 120 ? { rightDrawerOpen: true } : {}),
			stored: {
				...prev.stored,
				right: { ...prev.stored.right, tab: "needs" },
			},
		}));
	}, [dimensions.width, now]);

	const sendApprovalResolution = useCallback(
		async (
			approval: CockpitState["approvals"][number],
			action: "approve" | "deny" | "reply",
			grantScope?: "once" | "session",
			note?: string,
		): Promise<void> => {
			const nowMs = now();
			if (nowMs < approvalArmAtRef.current) return;
			if (nowMs - lastResolveAtRef.current < 400) return;
			lastResolveAtRef.current = nowMs;
			approvalArmAtRef.current = nowMs + 400;
			try {
				await client.resolveApproval(approval.id, {
					action,
					digest: approval.digest,
					...(grantScope === undefined ? {} : { grantScope }),
					...(note === undefined ? {} : { note }),
				});
				setState((current) => {
					const ordered = sortApprovals(current.approvals);
					const index = ordered.findIndex((item) => item.id === approval.id);
					const after =
						ordered.slice(index + 1).find((item) => item.id !== approval.id) ??
						ordered.find((item) => item.id !== approval.id) ??
						null;
					return {
						...current,
						focusedApprovalId: after?.id ?? null,
						approvalNotice: null,
						noteField:
							current.noteField?.approvalId === approval.id ? null : current.noteField,
					};
				});
			} catch (error) {
				if (error instanceof ApiRequestError && error.code === "approval_already_resolved") {
					const currentStatus =
						typeof error.body.currentStatus === "string"
							? error.body.currentStatus
							: "resolved";
					setState((prev) => ({
						...prev,
						approvalNotice: {
							approvalId: approval.id,
							text: `já resolvida (${sanitizeDisplay(currentStatus)})`,
						},
					}));
					return;
				}
				const code = sanitizeDisplay(errorCodeOf(error));
				setState((prev) => ({
					...prev,
					approvalNotice: { approvalId: approval.id, text: code },
				}));
				setStatusMessage(`erro: ${code}`);
			}
		},
		[client, now, setStatusMessage],
	);

	const openApprovalNote = useCallback(() => {
		const current = stateRef.current;
		const approval = current.approvals.find((item) => item.id === current.focusedApprovalId);
		if (approval === undefined) return;
		setState((prev) => ({
			...prev,
			noteField: { approvalId: approval.id, text: "", error: null },
		}));
	}, []);

	const submitApprovalNote = useCallback(async () => {
		const current = stateRef.current;
		const note = current.noteField;
		if (note === null) return;
		const trimmed = note.text.trim();
		if (trimmed.length < 1 || trimmed.length > 2000) {
			setState((prev) => ({
				...prev,
				noteField: { ...note, error: "nota deve ter 1..2000 caracteres" },
			}));
			return;
		}
		const approval = current.approvals.find((item) => item.id === note.approvalId);
		if (approval === undefined) return;
		await sendApprovalResolution(approval, "reply", undefined, trimmed);
	}, [sendApprovalResolution]);

	const openApprovalSource = useCallback(() => {
		const current = stateRef.current;
		const approval = current.approvals.find((item) => item.id === current.focusedApprovalId);
		if (approval === undefined || approval.sourceType !== "session") return;
		const session = current.sessions.find((item) => item.id === approval.sourceId);
		if (session === undefined) return;
		selectSession(approval.sourceId);
	}, [selectSession]);

	const replaceSessionInState = useCallback((session: Session) => {
		setState((prev) => ({
			...prev,
			sessions: replaceSession(prev.sessions, session),
		}));
	}, []);

	const confirmDiscardBody = useCallback(
		(
			body: Record<string, unknown>,
			session: Session,
		): CockpitState["confirm"] => {
			const lines: string[] = [];
			const changed = Array.isArray(body.changed)
				? body.changed.filter((item): item is string => typeof item === "string")
				: [];
			const changedCount = typeof body.changedCount === "number" ? body.changedCount : changed.length;
			const unlanded = typeof body.unlandedCommits === "number" ? body.unlandedCommits : 0;
			if (unlanded > 0) lines.push(`• ${unlanded} commit(s) não publicado(s)`);
			for (const path of changed) lines.push(`• ${path}`);
			if (changedCount > changed.length) lines.push(`+${changedCount - changed.length} mais`);
			const ignoredRaw = Array.isArray(body.ignored) ? body.ignored : [];
			const ignored = ignoredRaw
				.map((item) =>
					typeof item === "object" && item !== null
						? (item as { path?: unknown; sensitive?: unknown; size?: unknown })
						: null,
				)
				.filter(
					(item): item is { path: string; sensitive?: unknown; size?: unknown } =>
						item !== null && typeof item.path === "string",
				);
			const sortedIgnored = [
				...ignored.filter((item) => item.sensitive === true),
				...ignored.filter((item) => item.sensitive !== true),
			];
			for (const item of sortedIgnored) {
				lines.push(`• ${item.sensitive === true ? "[sensível] " : ""}${item.path}`);
			}
			const ignoredCount = typeof body.ignoredCount === "number" ? body.ignoredCount : ignored.length;
			if (ignoredCount > ignored.length) lines.push(`+${ignoredCount - ignored.length} mais`);
			const nested = Array.isArray(body.nestedRepositories)
				? body.nestedRepositories.filter((item): item is string => typeof item === "string")
				: [];
			for (const path of nested) lines.push(`• repositório aninhado: ${path}`);
			const digest = typeof body.digest === "string" ? body.digest : null;
			return {
				kind: "discard_worktree",
				sessionId: session.id,
				title: `Descartar ${session.worktree?.path ?? ""}? [y/N]`,
				lines,
				confirmDigest: digest,
				confirmPath: session.worktree?.path ?? null,
				armedAt: now() + 400,
				error: null,
			};
		},
		[now],
	);

	const confirmIgnoredBody = useCallback(
		(
			body: Record<string, unknown>,
			session: Session,
		): CockpitState["confirm"] => {
			const lines: string[] = [];
			const nonDisposable = Array.isArray(body.nonDisposable) ? body.nonDisposable : [];
			const entries = nonDisposable
				.map((item) =>
					typeof item === "object" && item !== null
						? (item as { path?: unknown; sensitive?: unknown; size?: unknown; ctime?: unknown })
						: null,
				)
				.filter(
					(item): item is { path: string; sensitive?: unknown; size?: unknown } =>
						item !== null && typeof item.path === "string",
				);
			for (const item of [
				...entries.filter((entry) => entry.sensitive === true),
				...entries.filter((entry) => entry.sensitive !== true),
			]) {
				lines.push(`• ${item.sensitive === true ? "[sensível] " : ""}${item.path}`);
			}
			const count =
				typeof body.nonDisposableCount === "number" ? body.nonDisposableCount : entries.length;
			if (count > entries.length) lines.push(`+${count - entries.length} mais`);
			if (typeof body.disposableCount === "number" && body.disposableCount > 0) {
				lines.push(`• ${body.disposableCount} diretório(s) descartável(is)`);
			}
			const nested = Array.isArray(body.nestedRepositories)
				? body.nestedRepositories.filter((item): item is string => typeof item === "string")
				: [];
			for (const path of nested) lines.push(`• repositório aninhado: ${path}`);
			return {
				kind: "discard_ignored",
				sessionId: session.id,
				title: "Liberar descartando estes ignorados? [y/N]",
				lines,
				confirmDigest: typeof body.digest === "string" ? body.digest : null,
				confirmPath: null,
				armedAt: now() + 400,
				error: null,
			};
		},
		[now],
	);

	const releaseWorktreeAction = useCallback(
		async (sessionId: string) => {
			try {
				if (client.releaseWorktree === undefined) return;
				const updated = await client.releaseWorktree(sessionId, {});
				replaceSessionInState(updated);
			} catch (error) {
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			}
		},
		[client, replaceSessionInState, setStatusMessage],
	);

	const discardWorktreeAction = useCallback(
		async (sessionId: string) => {
			const session = stateRef.current.sessions.find((item) => item.id === sessionId);
			if (session === undefined) return;
			try {
				if (client.discardWorktree === undefined) return;
				const result = await client.discardWorktree(sessionId, {
					requestId: requestId("wtd"),
				});
				replaceSessionInState(result.session);
			} catch (error) {
				if (error instanceof ApiRequestError && error.code === "confirm_required") {
					setState((prev) => ({
						...prev,
						confirm: confirmDiscardBody(error.body, session),
					}));
					return;
				}
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			}
		},
		[client, confirmDiscardBody, replaceSessionInState, setStatusMessage],
	);

	const releaseDiscardIgnoredAction = useCallback(
		async (sessionId: string) => {
			const session = stateRef.current.sessions.find((item) => item.id === sessionId);
			if (
				session === undefined ||
				session.worktree === null ||
				session.worktree.reason !== "ignored_files"
			) {
				return;
			}
			try {
				if (client.releaseWorktree === undefined) return;
				const updated = await client.releaseWorktree(sessionId, { discardIgnored: true });
				replaceSessionInState(updated);
			} catch (error) {
				if (error instanceof ApiRequestError && error.code === "confirm_required") {
					setState((prev) => ({
						...prev,
						confirm: confirmIgnoredBody(error.body, session),
					}));
					return;
				}
				setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
			}
		},
		[client, confirmIgnoredBody, replaceSessionInState, setStatusMessage],
	);

	const submitConfirmYes = useCallback(async () => {
		const current = stateRef.current;
		const confirm = current.confirm;
		if (confirm.kind === "none") return;
		if (now() < confirm.armedAt) return;
		if (confirm.confirmDigest === null) return;
		const session = current.sessions.find((item) => item.id === confirm.sessionId);
		if (session === undefined) return;
		try {
			if (confirm.kind === "discard_worktree") {
				if (client.discardWorktree === undefined) return;
				const result = await client.discardWorktree(confirm.sessionId, {
					requestId: requestId("wtd"),
					...(confirm.confirmPath === null ? {} : { confirmPath: confirm.confirmPath }),
					confirmDigest: confirm.confirmDigest,
				});
				setState((prev) => ({
					...prev,
					confirm: { kind: "none" },
					sessions: replaceSession(prev.sessions, result.session),
				}));
				return;
			}
			if (client.releaseWorktree === undefined) return;
			const updated = await client.releaseWorktree(confirm.sessionId, {
				discardIgnored: true,
				confirmDigest: confirm.confirmDigest,
			});
			setState((prev) => ({
				...prev,
				confirm: { kind: "none" },
				sessions: replaceSession(prev.sessions, updated),
			}));
		} catch (error) {
			if (error instanceof ApiRequestError) {
				if (error.code === "state_changed") {
					const refreshed =
						confirm.kind === "discard_worktree"
							? confirmDiscardBody(error.body, session)
							: confirmIgnoredBody(error.body, session);
					setState((prev) => ({
						...prev,
						confirm: {
							...(refreshed.kind === "none"
								? { kind: "none" as const }
								: refreshed),
							...(refreshed.kind === "none"
								? {}
								: { error: "estado mudou; revise antes de confirmar" }),
						},
					}));
					return;
				}
				setState((prev) =>
					prev.confirm.kind === "none"
						? prev
						: {
								...prev,
								confirm: {
									...prev.confirm,
									armedAt: now() + 400,
									error: sanitizeDisplay(error.code),
								},
							},
				);
				return;
			}
			setStatusMessage(`erro: ${sanitizeDisplay(errorCodeOf(error))}`);
		}
	}, [client, confirmDiscardBody, confirmIgnoredBody, now, setStatusMessage]);

	const activeWorktreeSession = useCallback((): Session | null => {
		const current = stateRef.current;
		const active =
			current.sessions.find((item) => item.id === current.activeSessionId) ?? null;
		if (active !== null && active.worktree?.state === "preserved") return active;
		if (current.focus === "sessions" || current.focus === "projects") {
			return (
				current.sessions.find((item) => item.worktree?.state === "preserved") ?? null
			);
		}
		return active;
	}, []);

	const requestReleaseWorktree = useCallback(() => {
		const session = activeWorktreeSession();
		if (session === null || session.worktree?.state !== "preserved") {
			setStatusMessage("nenhuma worktree preservada");
			return;
		}
		void releaseWorktreeAction(session.id);
	}, [activeWorktreeSession, releaseWorktreeAction, setStatusMessage]);

	const requestDiscardWorktree = useCallback(() => {
		const session = activeWorktreeSession();
		if (session === null || session.worktree?.state !== "preserved") {
			setStatusMessage("nenhuma worktree preservada");
			return;
		}
		void discardWorktreeAction(session.id);
	}, [activeWorktreeSession, discardWorktreeAction, setStatusMessage]);

	const requestReleaseDiscardIgnored = useCallback(() => {
		const session = activeWorktreeSession();
		if (session === null || session.worktree?.state !== "preserved") {
			setStatusMessage("nenhuma worktree preservada");
			return;
		}
		if (session.worktree.reason !== "ignored_files") {
			setStatusMessage("worktree não preservada por ignorados");
			return;
		}
		void releaseDiscardIgnoredAction(session.id);
	}, [activeWorktreeSession, releaseDiscardIgnoredAction, setStatusMessage]);

	const jumpNextAttention = useCallback(() => {
		const current = stateRef.current;
		const target = nextAttention(current.sessions, current.activeSessionId);
		if (target === null) {
			setStatusMessage("nenhuma sessão pendente");
			patch((prevOverlay) => ({ ...prevOverlay, overlay: { kind: "none" } }));
			return;
		}
		const rightTab: RightTab = target.agentState === "needs_input" ? "needs" : "diff";
		setState((prev) => {
			const changed = prev.activeSessionId !== target.id;
			return {
				...prev,
				activeSessionId: target.id,
				activeProjectId: target.projectId,
				...(changed ? { entries: [], turns: [], fragment: null, lastSeq: 0 } : {}),
				centerTab: "chat",
				focus: "chat",
				mode: "NORMAL",
				overlay: { kind: "none" },
				rightTab,
				...(dimensions.width < 120 ? { rightDrawerOpen: true } : {}),
				stored: {
					...prev.stored,
					activeSessionId: target.id,
					center: { ...prev.stored.center, tab: "chat" },
					right: { ...prev.stored.right, tab: rightTab },
				},
			};
		});
	}, [dimensions.width, patch, setStatusMessage]);

	const runLeaderAction = useCallback(
		(action: string) => {
			switch (action) {
				case "toggle_left_sidebar":
				case "cycle_left_sidebar":
					cycleLeftSidebar();
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "toggle_right_sidebar":
					toggleRightSidebar();
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "focus_chat":
				case "center_chat":
					setState((current) => ({
						...current,
						centerTab: "chat",
						focus: "chat",
						mode: "INSERT",
						overlay: { kind: "none" },
						stored: {
							...current.stored,
							center: { ...current.stored.center, tab: "chat" },
						},
					}));
					return;
				case "focus_editor":
				case "center_editor":
					setState((current) => ({
						...current,
						centerTab: "editor",
						focus: "editor",
						mode: "NORMAL",
						overlay: { kind: "none" },
						stored: {
							...current.stored,
							center: { ...current.stored.center, tab: "editor" },
						},
					}));
					return;
				case "focus_approvals":
					focusApprovals();
					return;
				case "focus_files":
					openRightPane("files", "files");
					return;
				case "open_diff":
					openRightPane("diff", "diff");
					return;
				case "open_limits":
					openRightPane("limits", "limits");
					return;
				case "center_board":
					openBoard(stateRef.current.activeProjectId);
					return;
				case "open_board":
					openBoard(null);
					return;
				case "focus_sessions":
					setState((current) => ({
						...current,
						focus: "sessions",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "focus_projects":
					setState((current) => ({
						...current,
						focus: "projects",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "select_model":
					openModelPicker();
					return;
				case "toggle_terminal":
					toggleTerminal();
					return;
				case "handoff":
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					triggerHandoff();
					return;
				case "next_attention":
					jumpNextAttention();
					return;
				case "toggle_smart_zone":
					setStored((stored) => ({ ...stored, smartZoneCollapsed: !stored.smartZoneCollapsed }));
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "command_bar":
					openPalette();
					return;
				default:
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
			}
		},
		[
			cycleLeftSidebar,
			focusApprovals,
			jumpNextAttention,
			openBoard,
			openModelPicker,
			openPalette,
			openRightPane,
			patch,
			setStatusMessage,
			setStored,
			toggleRightSidebar,
			toggleTerminal,
			triggerHandoff,
		],
	);

	const dispatchAction = useCallback(
		(action: string) => {
			switch (action) {
				case "quit":
					quit();
					return;
				case "focus_composer":
				case "focus_chat":
					setState((current) => ({
						...current,
						focus: "chat",
						mode: "INSERT",
						centerTab: "chat",
						stored: {
							...current.stored,
							center: { ...current.stored.center, tab: "chat" },
						},
					}));
					return;
				case "abort":
					void abortActive();
					return;
				case "send":
					if (stateRef.current.mode === "INSERT") {
						void submitDraft();
					} else {
						setState((current) => ({ ...current, focus: "chat", centerTab: "chat", mode: "INSERT" }));
					}
					return;
				case "newline":
					composerRef.current?.insertText("\n");
					return;
				case "steer":
					void steerDraft();
					return;
				case "handoff":
					triggerHandoff();
					return;
				case "copy_command":
					void copyFocusedRunYourself();
					return;
				case "run_command":
					void runFocusedRunYourself();
					return;
				case "focus_approvals":
					focusApprovals();
					return;
				case "approve": {
					const current = stateRef.current;
					const approval = current.approvals.find(
						(item) => item.id === current.focusedApprovalId,
					);
					if (approval !== undefined) {
						void sendApprovalResolution(approval, "approve", "once");
					}
					return;
				}
				case "approve_session": {
					const current = stateRef.current;
					const approval = current.approvals.find(
						(item) => item.id === current.focusedApprovalId,
					);
					if (approval !== undefined && approval.allowedScopes.includes("session")) {
						void sendApprovalResolution(approval, "approve", "session");
					}
					return;
				}
				case "deny": {
					const current = stateRef.current;
					const approval = current.approvals.find(
						(item) => item.id === current.focusedApprovalId,
					);
					if (approval !== undefined) {
						void sendApprovalResolution(approval, "deny");
					}
					return;
				}
				case "reply":
					openApprovalNote();
					return;
				case "open_source":
					openApprovalSource();
					return;
				case "focus_files":
					openRightPane("files", "files");
					return;
				case "open_diff":
					openRightPane("diff", "diff");
					return;
				case "open_limits":
					openRightPane("limits", "limits");
					return;
				case "filter":
					cycleBoardFilter();
					return;
				case "up":
					filesUp();
					return;
				case "open":
					filesOpenSelected();
					return;
				case "open_editor":
					if (stateRef.current.focus === "files") {
						filesOpenInEditor();
					} else if (stateRef.current.focus === "diff") {
						diffOpenEditor();
					}
					return;
				case "open_external":
					if (stateRef.current.focus === "editor") {
						void launchEditor("");
					}
					return;
				case "close":
					closeEditor();
					return;
				case "toggle_right_sidebar":
					toggleRightSidebar();
					return;
				case "toggle_left_sidebar":
				case "cycle_left_sidebar":
					cycleLeftSidebar();
					return;
				case "toggle_focus_mode":
					setState((current) => ({
						...current,
						stored: {
							...current.stored,
							left: {
								...current.stored.left,
								mode: current.stored.left.mode === "hidden" ? "expanded" : "hidden",
							},
							right: {
								...current.stored.right,
								mode: current.stored.right.mode === "hidden" ? "expanded" : "hidden",
							},
						},
					}));
					return;
				case "command_bar":
					openPalette();
					return;
				case "select_model":
					openModelPicker();
					return;
				case "toggle_terminal":
					toggleTerminal();
					return;
				case "settle":
					void toggleSettle();
					return;
				case "toggle_settled":
					setStored((stored) => ({
						...stored,
						left: { ...stored.left, showSettled: !stored.left.showSettled },
					}));
					return;
				case "sidebar_narrow":
					adjustSidebar(-2);
					return;
				case "sidebar_widen":
					adjustSidebar(2);
					return;
				case "new_session":
					openNewSessionForm();
					return;
				case "register_project":
					openRegisterProjectForm();
					return;
				case "toggle_section":
					setState((current) => {
						if (current.focus === "projects") {
							return {
								...current,
								stored: {
									...current.stored,
									left: { ...current.stored.left, projectsOpen: !current.stored.left.projectsOpen },
								},
							};
						}
						return {
							...current,
							stored: {
								...current.stored,
								left: { ...current.stored.left, sessionsOpen: !current.stored.left.sessionsOpen },
							},
						};
					});
					return;
				case "open_palette":
					openPalette();
					return;
				case "release_worktree":
					requestReleaseWorktree();
					return;
				case "discard_worktree":
					requestDiscardWorktree();
					return;
				case "release_discard_ignored":
					requestReleaseDiscardIgnored();
					return;
				default:
					runLeaderAction(action);
			}
		},
		[
			abortActive,
			adjustSidebar,
			closeEditor,
			copyFocusedRunYourself,
			cycleBoardFilter,
			diffOpenEditor,
			cycleLeftSidebar,
			filesOpenInEditor,
			filesOpenSelected,
			filesUp,
			focusApprovals,
			launchEditor,
			openApprovalNote,
			openApprovalSource,
			openModelPicker,
			openNewSessionForm,
			openPalette,
			openRegisterProjectForm,
			openRightPane,
			quit,
			runLeaderAction,
			runFocusedRunYourself,
			sendApprovalResolution,
			steerDraft,
			toggleTerminal,
			triggerHandoff,
			requestDiscardWorktree,
			requestReleaseDiscardIgnored,
			requestReleaseWorktree,
			setStatusMessage,
			setStored,
			submitDraft,
			toggleRightSidebar,
			toggleSettle,
		],
	);

	const paletteScopes = useMemo(
		() => ["Tudo", "Sessões", "Projetos", "Board", "Arquivos", "Ações", "Skills", "Temas"],
		[],
	);

	const paletteCatalog = useMemo<readonly PaletteItem[]>(() => {
		const items: PaletteItem[] = [];
		const chordOf = (scope: KeybindScope, action: string): string =>
			keymap[scope]?.[action]?.[0] ?? "";
		for (const session of state.sessions) {
			items.push({
				id: `session:${session.id}`,
				label: session.title === "" ? "Nova sessão" : session.title,
				chord: "",
				scope: "Sessões",
				run: () => selectSession(session.id),
			});
		}
		for (const project of state.projects) {
			items.push({
				id: `project:${project.id}`,
				label: project.name,
				chord: "",
				scope: "Projetos",
				run: () => selectProjectContext(project.id),
			});
		}
		items.push({
			id: "board:todos",
			label: "Abrir Board Unificado (Todos os projetos)",
			chord: "",
			scope: "Board",
			run: () => openBoard(null),
		});
		for (const project of state.projects) {
			items.push({
				id: `board:${project.id}`,
				label: `Board (${project.name})`,
				chord: "",
				scope: "Board",
				run: () => openBoard(project.id),
			});
		}
		const fileItems = new Set<string>();
		for (const entry of state.files.entries) {
			if (entry.kind !== "file") continue;
			const path =
				state.files.path === "" ? entry.name : `${state.files.path}/${entry.name}`;
			fileItems.add(path);
			items.push({
				id: `file:${path}`,
				label: path,
				chord: "",
				scope: "Arquivos",
				run: () => {
					if (state.files.scope !== null) {
						openEditorPath(path, { scope: state.files.scope, id: state.files.id });
					}
				},
			});
		}
		for (const path of state.recentFiles) {
			if (fileItems.has(path)) continue;
			items.push({
				id: `recent:${path}`,
				label: path,
				chord: "",
				scope: "Arquivos",
				run: () => openEditorPath(path),
			});
		}
		const actionSpecs: Array<{
			scope: KeybindScope;
			action: string;
			label: string;
			runAction: string;
		}> = [
			{ scope: "navigation", action: "new_session", label: "Nova sessão", runAction: "new_session" },
			{ scope: "navigation", action: "register_project", label: "Registrar projeto", runAction: "register_project" },
			{ scope: "navigation", action: "settle", label: "Assentar sessão", runAction: "settle" },
			{ scope: "navigation", action: "toggle_settled", label: "Mostrar assentadas", runAction: "toggle_settled" },
			{ scope: "navigation", action: "release_worktree", label: "Liberar worktree", runAction: "release_worktree" },
			{ scope: "navigation", action: "discard_worktree", label: "Descartar worktree", runAction: "discard_worktree" },
			{ scope: "navigation", action: "release_discard_ignored", label: "Liberar descartando ignorados", runAction: "release_discard_ignored" },
			{ scope: "chat", action: "handoff", label: "Handoff", runAction: "handoff" },
			{ scope: "leader", action: "select_model", label: "Trocar modelo", runAction: "select_model" },
			{ scope: "leader", action: "toggle_terminal", label: "Terminal da worktree", runAction: "toggle_terminal" },
			{ scope: "leader", action: "next_attention", label: "Salto de frota", runAction: "next_attention" },
			{ scope: "leader", action: "command_bar", label: "Abrir Command Palette", runAction: "command_bar" },
			{ scope: "leader", action: "focus_sessions", label: "Focar Sessions", runAction: "focus_sessions" },
			{ scope: "leader", action: "focus_projects", label: "Focar Projects", runAction: "focus_projects" },
			{ scope: "leader", action: "open_board", label: "Abrir Board Unificado (Todos os projetos)", runAction: "open_board" },
			{ scope: "leader", action: "focus_chat", label: "Focar Chat", runAction: "focus_chat" },
			{ scope: "leader", action: "focus_editor", label: "Focar Editor", runAction: "focus_editor" },
			{ scope: "leader", action: "select_model", label: "Trocar Modelo / Modo", runAction: "select_model" },
			{ scope: "leader", action: "toggle_terminal", label: "Terminal da Worktree", runAction: "toggle_terminal" },
			{ scope: "leader", action: "handoff", label: "Handoff (nova sessão limpa)", runAction: "handoff" },
			{ scope: "leader", action: "toggle_smart_zone", label: "Colapsar/Expandir 🧠", runAction: "toggle_smart_zone" },
			{ scope: "leader", action: "cycle_left_sidebar", label: "Alternar sidebar esquerda", runAction: "cycle_left_sidebar" },
			{ scope: "leader", action: "toggle_right_sidebar", label: "Alternar sidebar direita", runAction: "toggle_right_sidebar" },
			{ scope: "leader", action: "focus_approvals", label: "Abrir Needs You", runAction: "focus_approvals" },
			{ scope: "leader", action: "focus_files", label: "Abrir Files", runAction: "focus_files" },
			{ scope: "leader", action: "open_diff", label: "Abrir Diff na direita", runAction: "open_diff" },
			{ scope: "leader", action: "open_limits", label: "Abrir Limits", runAction: "open_limits" },
			{ scope: "leader", action: "center_chat", label: "Abrir Chat", runAction: "center_chat" },
			{ scope: "leader", action: "center_board", label: "Painel central", runAction: "center_board" },
			{ scope: "leader", action: "center_editor", label: "Abrir Editor", runAction: "center_editor" },
		];
		for (const spec of actionSpecs) {
			items.push({
				id: `action:${spec.scope}:${spec.action}:${spec.label}`,
				label: spec.label,
				chord: chordOf(spec.scope, spec.action),
				scope: "Ações",
				run: () => dispatchAction(spec.runAction),
			});
		}
		for (const skill of state.skills) {
			items.push({
				id: `skill:${skill.path}`,
				label: skill.name,
				chord: "",
				scope: "Skills",
				run: () => openEditorPath(skill.path),
			});
		}
		for (const themeName of ["catppuccin-mocha", "catppuccin-latte", "kanagawa-wave", "omarchy"] as const) {
			items.push({
				id: `theme:${themeName}`,
				label: themeName,
				chord: "",
				scope: "Temas",
				run: () => {
					void applyTheme(themeName);
				},
			});
		}
		return items;
	}, [
		applyTheme,
		dispatchAction,
		keymap,
		openBoard,
		openEditorPath,
		selectProjectContext,
		selectSession,
		state.files,
		state.projects,
		state.recentFiles,
		state.sessions,
		state.skills,
	]);

	const paletteVisibleItems = useMemo(() => {
		if (state.overlay.kind !== "palette") return [];
		const scopeName = paletteScopes[state.overlay.scopeIndex] ?? "Tudo";
		const scoped =
			state.overlay.scopeIndex === 0
				? paletteCatalog
				: paletteCatalog.filter((item) => item.scope === scopeName);
		return rankPaletteItems(scoped, state.overlay.query);
	}, [paletteCatalog, paletteScopes, state.overlay]);

	const formEditText = useCallback(
		(field: "title" | "name" | "rootPath", text: string) => {
			setState((current) => {
				if (current.form.kind === "new_session") {
					return { ...current, form: { ...current.form, title: text, error: null } };
				}
				if (current.form.kind === "register_project") {
					return {
						...current,
						form: {
							...current.form,
							...field === "rootPath" ? { rootPath: text } : { name: text },
							error: null,
						},
					};
				}
				return current;
			});
		},
		[],
	);

	useKeyboard((key) => {
		if (key.eventType === "release") {
			return;
		}
		const current = stateRef.current;
		const chord = chordFromKeyEvent(key);
		if (current.noteField !== null) {
			key.preventDefault();
			key.stopPropagation();
			const note = current.noteField;
			if (key.name === "escape") {
				patch((prev) => ({ ...prev, noteField: null }));
				return;
			}
			if (key.name === "enter" || key.name === "return") {
				void submitApprovalNote();
				return;
			}
			if (key.name === "backspace") {
				patch((prev) => ({
					...prev,
					noteField: { ...note, text: note.text.slice(0, -1), error: null },
				}));
				return;
			}
			const character = keyCharOf(key);
			if (character !== null) {
				patch((prev) => ({
					...prev,
					noteField: {
						...note,
						text: `${note.text}${character}`.slice(0, 2000),
						error: null,
					},
				}));
			}
			return;
		}
		if (current.confirm.kind !== "none") {
			key.preventDefault();
			key.stopPropagation();
			if (key.name === "escape" || key.name === "n") {
				setState((prev) => ({ ...prev, confirm: { kind: "none" } }));
				return;
			}
			if (key.name === "y") {
				void submitConfirmYes();
			}
			return;
		}
		if (current.focus === "needs" && current.mode === "NORMAL" && key.repeated === true) {
			key.preventDefault();
			key.stopPropagation();
			return;
		}
		if (current.form.kind !== "none") {
			key.preventDefault();
			key.stopPropagation();
			const form = current.form;
			if (key.name === "escape") {
				patch((prev) => ({ ...prev, form: { kind: "none" } }));
				return;
			}
			if (key.name === "enter" || key.name === "return") {
				if (form.kind === "new_session") {
					void submitNewSessionForm();
				} else {
					void submitRegisterProjectForm();
				}
				return;
			}
			if (key.name === "tab") {
				setState((prev) => {
					if (prev.form.kind === "new_session") {
						const order: Array<"title" | "project" | "isolated"> = ["title", "project", "isolated"];
						const index = order.indexOf(prev.form.field);
						const delta = key.shift === true ? -1 : 1;
						const field = order[(index + delta + order.length) % order.length] ?? "title";
						return { ...prev, form: { ...prev.form, field } };
					}
					if (prev.form.kind === "register_project") {
						const order: Array<"name" | "rootPath"> = ["name", "rootPath"];
						const index = order.indexOf(prev.form.field);
						const delta = key.shift === true ? -1 : 1;
						const field = order[(index + delta + order.length) % order.length] ?? "name";
						return { ...prev, form: { ...prev.form, field } };
					}
					return prev;
				});
				return;
			}
			if (form.kind === "new_session") {
				if (form.field === "project") {
					if (key.name === "left" || key.name === "right") {
						setState((prev) => {
							if (prev.form.kind !== "new_session") return prev;
							const choices: Array<string | null> = [
								null,
								...prev.projects.map((project) => project.id),
							];
							const index = choices.indexOf(prev.form.projectId);
							const delta = key.name === "left" ? -1 : 1;
							const projectId =
								choices[(index + delta + choices.length) % choices.length] ?? null;
							return { ...prev, form: { ...prev.form, projectId, error: null } };
						});
					}
					return;
				}
				if (form.field === "isolated") {
					const toggled =
						key.name === "y"
							? true
							: key.name === "n"
								? false
								: key.name === "space" || key.name === "left" || key.name === "right"
									? !form.isolated
									: null;
					if (toggled !== null) {
						setState((prev) => ({
							...prev,
							form: { ...form, isolated: toggled, error: null },
						}));
					}
					return;
				}
				if (key.name === "backspace") {
					formEditText("title", form.title.slice(0, -1));
					return;
				}
				const character = keyCharOf(key);
				if (character !== null) {
					formEditText("title", `${form.title}${character}`);
				}
				return;
			}
			if (form.kind === "register_project") {
				if (key.name === "backspace") {
					const next =
						form.field === "name"
							? form.name.slice(0, -1)
							: form.rootPath.slice(0, -1);
					formEditText(form.field, next);
					return;
				}
				const character = keyCharOf(key);
				if (character !== null) {
					const field = form.field;
					const currentText = field === "name" ? form.name : form.rootPath;
					formEditText(field, `${currentText}${character}`);
				}
				return;
			}
			return;
		}
		if (current.overlay.kind === "model_picker") {
			key.preventDefault();
			key.stopPropagation();
			const picker = current.overlay.picker;
			if (key.name === "escape") {
				closeOverlay();
				return;
			}
			if (key.name === "enter" || key.name === "return") {
				void settleModelPicker();
				return;
			}
			const chosen = picker.models[picker.selectedModel];
			if (key.name === "up" || key.name === "down") {
				if (picker.models.length === 0) return;
				const delta = key.name === "up" ? -1 : 1;
				const selectedModel =
					(((picker.selectedModel + delta) % picker.models.length) + picker.models.length) %
					picker.models.length;
				const model = picker.models[selectedModel];
				const selectedThinking =
					model === undefined || model.thinkingLevels.length === 0
						? 0
						: Math.min(picker.selectedThinking, model.thinkingLevels.length - 1);
				setState((prev) =>
					prev.overlay.kind !== "model_picker"
						? prev
						: {
								...prev,
								overlay: {
									kind: "model_picker",
									picker: { ...picker, selectedModel, selectedThinking },
								},
							},
				);
				return;
			}
			if (key.name === "left" || key.name === "right") {
				if (chosen === undefined || chosen.thinkingLevels.length === 0) return;
				const delta = key.name === "left" ? -1 : 1;
				const count = chosen.thinkingLevels.length;
				const selectedThinking = (((picker.selectedThinking + delta) % count) + count) % count;
				setState((prev) =>
					prev.overlay.kind !== "model_picker"
						? prev
						: {
								...prev,
								overlay: {
									kind: "model_picker",
									picker: { ...picker, selectedThinking },
								},
							},
				);
				return;
			}
			if (key.name === "tab" || key.name === "space") {
				setState((prev) =>
					prev.overlay.kind !== "model_picker"
						? prev
						: {
								...prev,
								overlay: {
									kind: "model_picker",
									picker: {
										...picker,
										selectedPermission:
											picker.selectedPermission === "ask" ? "auto" : "ask",
									},
								},
							},
				);
				return;
			}
			return;
		}
		if (current.overlay.kind === "palette") {
			key.preventDefault();
			key.stopPropagation();
			const overlay = current.overlay;
			if (key.name === "escape") {
				closeOverlay();
				return;
			}
			if (key.name === "tab") {
				const delta = key.shift === true ? -1 : 1;
				const count = paletteScopes.length;
				const scopeIndex =
					(((overlay.scopeIndex + delta) % count) + count) % count;
				patch((prev) => ({
					...prev,
					overlay: { ...overlay, scopeIndex, selected: 0 },
				}));
				return;
			}
			if (key.name === "up" || key.name === "down") {
				const count = paletteVisibleItems.length;
				if (count === 0) return;
				const delta = key.name === "up" ? -1 : 1;
				const selected =
					(((overlay.selected + delta) % count) + count) % count;
				patch((prev) => ({
					...prev,
					overlay: { ...overlay, selected },
				}));
				return;
			}
			if (key.name === "backspace") {
				patch((prev) => ({
					...prev,
					overlay: { ...overlay, query: overlay.query.slice(0, -1), selected: 0 },
				}));
				return;
			}
			if (key.name === "enter" || key.name === "return") {
				const chosen = paletteVisibleItems[overlay.selected] ?? paletteVisibleItems[0];
				if (chosen !== undefined) {
					patch((prev) => ({ ...prev, overlay: { kind: "none" } }));
					chosen.run();
				}
				return;
			}
			const character = keyCharOf(key);
			if (character !== null) {
				patch((prev) => ({
					...prev,
					overlay: {
						...overlay,
						query: `${overlay.query}${character}`,
						selected: 0,
					},
				}));
			}
			return;
		}
		if (current.overlay.kind === "leader") {
			key.preventDefault();
			key.stopPropagation();
			if (key.name === "escape") {
				closeOverlay();
				return;
			}
			if (chord !== null) {
				for (const action of actionsForKeymap(keymap, "leader", chord)) {
					runLeaderAction(action);
					return;
				}
			}
			closeOverlay();
			return;
		}
		if (current.overlay.kind === "next") {
			key.preventDefault();
			key.stopPropagation();
			if (chord !== null) {
				for (const action of actionsForKeymap(keymap, "next", chord)) {
					runLeaderAction(action === "attention" ? "next_attention" : action);
					return;
				}
			}
			closeOverlay();
			return;
		}
		if (current.form.kind !== "none") {
			return;
		}
		if (
			current.mode === "TERM" &&
			current.focus === "terminal" &&
			current.terminal.open &&
			current.overlay.kind === "none" &&
			current.form.kind === "none" &&
			current.confirm.kind === "none" &&
			current.noteField === null
		) {
			key.preventDefault();
			key.stopPropagation();
			if (key.name === "escape") {
				setState((prev) => ({ ...prev, mode: "NORMAL", focus: "chat" }));
				return;
			}
			if (key.name === "enter" || key.name === "return") {
				void submitTerminal();
				return;
			}
			if (key.ctrl === true && key.name === "c") {
				ctrlCTerminal();
				return;
			}
			if (key.name === "tab") {
				const chip =
					TERMINAL_CHIPS[terminalChipIndexRef.current % TERMINAL_CHIPS.length] ?? "";
				terminalChipIndexRef.current += 1;
				updateTerminal({ input: chip, status: null });
				return;
			}
			if (key.name === "backspace") {
				setState((prev) => ({
					...prev,
					terminal: {
						...prev.terminal,
						input: prev.terminal.input.slice(0, -1),
						status: null,
					},
				}));
				return;
			}
			if (chord !== null) {
				const globalActions = actionsForKeymap(keymap, "global", chord);
				if (globalActions.includes("toggle_terminal")) {
					dispatchAction("toggle_terminal");
					return;
				}
			}
			const character = keyCharOf(key);
			if (character !== null) {
				setState((prev) => ({
					...prev,
					terminal: {
						...prev.terminal,
						input: `${prev.terminal.input}${character}`.slice(0, 20000),
						status: null,
					},
				}));
			}
			return;
		}
		if (current.mode === "INSERT") {
			if (key.name === "escape") {
				key.preventDefault();
				key.stopPropagation();
				setState((prev) => ({ ...prev, mode: "NORMAL", focus: prev.focus === "chat" ? "chat" : prev.focus }));
				return;
			}
			if (chord === null) {
				return;
			}
			const globalActions = actionsForKeymap(keymap, "global", chord);
			const chatActions = actionsForKeymap(keymap, "chat", chord);
			const candidateActions = [...globalActions, ...chatActions];
			const allowed = candidateActions.filter((action) => INSERT_ACTIONS.has(action));
			if (allowed.length === 0) {
				return;
			}
			const chosen =
				allowed.find((action) => action === "send") ??
				allowed.find((action) => action === "newline") ??
				allowed.find((action) => action === "abort") ??
				allowed[0];
			if (chosen === undefined) {
				return;
			}
			key.preventDefault();
			key.stopPropagation();
			if (chosen === "newline") {
				composerRef.current?.insertText("\n");
				return;
			}
			if (chosen === "abort") {
				void abortActive();
				return;
			}
			if (chosen === "select_model") {
				dispatchAction("select_model");
				return;
			}
			if (chosen === "toggle_terminal") {
				dispatchAction("toggle_terminal");
				return;
			}
			if (chosen === "command_bar") {
				dispatchAction("command_bar");
				return;
			}
			if (chosen === "steer") {
				dispatchAction("steer");
				return;
			}
			void submitDraft();
			return;
		}
		if (current.form.kind === "none" && current.confirm.kind !== "none") {
			return;
		}
		if (chord === null) {
			return;
		}
		if (current.focus === "diff") {
			if (key.name === "j" || key.name === "down") {
				key.preventDefault();
				key.stopPropagation();
				diffMove(1);
				return;
			}
			if (key.name === "k" || key.name === "up") {
				key.preventDefault();
				key.stopPropagation();
				diffMove(-1);
				return;
			}
		}
		if (current.focus === "files") {
			if (key.name === "j" || key.name === "down") {
				key.preventDefault();
				key.stopPropagation();
				filesMove(1);
				return;
			}
			if (key.name === "k" || key.name === "up") {
				key.preventDefault();
				key.stopPropagation();
				filesMove(-1);
				return;
			}
		}
		if (current.focus === "editor") {
			if (key.name === "j") {
				key.preventDefault();
				key.stopPropagation();
				scrollEditor(1);
				return;
			}
			if (key.name === "k") {
				key.preventDefault();
				key.stopPropagation();
				scrollEditor(-1);
				return;
			}
			if (key.ctrl === true && key.name === "d") {
				key.preventDefault();
				key.stopPropagation();
				scrollEditor(10);
				return;
			}
			if (key.ctrl === true && key.name === "u") {
				key.preventDefault();
				key.stopPropagation();
				scrollEditor(-10);
				return;
			}
			if (key.name === "g") {
				key.preventDefault();
				key.stopPropagation();
				scrollEditor(0, key.shift === true ? "bottom" : 0);
				return;
			}
		}
		const focusedEntry =
			current.focusedCardSeq === null
				? undefined
				: current.entries.find((entry) => entry.seq === current.focusedCardSeq);
		const chatCardOf = (entry: Entry): boolean => {
			if (entry.kind === "diff_card" || entry.kind === "run_yourself") return true;
			if (entry.kind !== "notice" || !isRecord(entry.payload)) return false;
			return (entry.payload as Record<string, unknown>).code === "handoff_to";
		};
		const cardEntry =
			focusedEntry !== undefined && chatCardOf(focusedEntry)
				? focusedEntry
				: current.entries.toReversed().find(chatCardOf);
		if (current.focus === "chat" && current.mode === "NORMAL" && cardEntry !== undefined) {
			const payload = (isRecord(cardEntry.payload) ? cardEntry.payload : {}) as Record<string, unknown>;
			const isHandoffLink = cardEntry.kind === "notice" && payload.code === "handoff_to";
			if (isHandoffLink && (key.name === "enter" || key.name === "return")) {
				key.preventDefault();
				key.stopPropagation();
				if (typeof payload.sessionId === "string" && payload.sessionId !== "") {
					openHandoffLink(payload.sessionId);
				}
				return;
			}
			if (cardEntry.kind === "diff_card") {
				if (key.name === "enter" || key.name === "return") {
					key.preventDefault();
					key.stopPropagation();
					toggleDiffCard(cardEntry.seq);
					return;
				}
				if (key.name === "o") {
					key.preventDefault();
					key.stopPropagation();
					openRightPane("diff", "diff");
					return;
				}
				if (key.name === "e") {
					key.preventDefault();
					key.stopPropagation();
					const diffPayload = cardEntry.payload as { readonly diff?: unknown };
					const diffText = typeof diffPayload.diff === "string" ? diffPayload.diff : "";
					const match = /^\+\+\+ b\/(.+)$/m.exec(diffText);
					const firstPath = match?.[1]?.trim() ?? "";
					if (firstPath !== "" && current.activeSessionId !== null) {
						void openEditorFile(firstPath, {
							scope: "session",
							id: current.activeSessionId,
						});
					}
					return;
				}
			}
		}
		if (key.name === "space" && chord === "space") {
			key.preventDefault();
			key.stopPropagation();
			openOverlay({ kind: "leader" });
			return;
		}
		const globalActions = actionsForKeymap(keymap, "global", chord);
		if (chord === "]" && globalActions.includes("next_prefix")) {
			key.preventDefault();
			key.stopPropagation();
			openOverlay({ kind: "next" });
			return;
		}
		if (globalActions.includes("next_prefix") && chord === "]") {
			key.preventDefault();
			key.stopPropagation();
			openOverlay({ kind: "next" });
			return;
		}
		const focusScope: KeybindScope | null =
			current.focus === "needs"
				? "approvals"
				: current.focus === "files"
					? "files"
					: current.focus === "diff"
						? "diff"
						: current.focus === "editor"
							? "editor"
							: current.focus === "board"
								? "board"
								: current.focus === "chat"
									? "chat"
									: current.focus === "terminal"
										? "terminal"
										: null;
		const scopedActions = focusScope === null ? [] : actionsForKeymap(keymap, focusScope, chord);
		if (focusScope === "board" && scopedActions.includes("filter")) {
			key.preventDefault();
			key.stopPropagation();
			dispatchAction("filter");
			return;
		}
		const sidebarFocused =
			current.focus === "sessions" ||
			current.focus === "projects" ||
			current.focus === "needs" ||
			current.focus === "files" ||
			current.focus === "diff" ||
			current.focus === "limits";
		const navigationActions = sidebarFocused
			? actionsForKeymap(keymap, "navigation", chord)
			: [];
		const combinedActions = [
			...scopedActions,
			...navigationActions.filter((action) => !scopedActions.includes(action)),
		];
		if (combinedActions.length > 0) {
			const action = combinedActions[0];
			if (action !== undefined) {
				key.preventDefault();
				key.stopPropagation();
				dispatchAction(action);
				return;
			}
		}
		if (globalActions.length > 0) {
			key.preventDefault();
			key.stopPropagation();
			const nonQuit = globalActions.find((action) => action !== "command_bar");
			const action = globalActions.includes("command_bar") ? "command_bar" : nonQuit ?? globalActions[0];
			if (action !== undefined) {
				dispatchAction(action);
			}
			return;
		}
		if (current.focus === "chat" && (key.name === "i" || key.name === "enter")) {
			key.preventDefault();
			key.stopPropagation();
			setState((prev) => ({ ...prev, mode: "INSERT", focus: "chat" }));
			return;
		}
		if (key.name === "escape") {
			key.preventDefault();
			if (current.focus === "editor" && current.editor.path !== "") {
				closeEditor();
				return;
			}
			if (current.rightDrawerOpen || current.leftDrawerOpen) {
				setState((prev) => ({
					...prev,
					rightDrawerOpen: false,
					leftDrawerOpen: false,
					focus:
						prev.centerTab === "board"
							? "board"
							: prev.centerTab === "editor"
								? "editor"
								: "chat",
				}));
			} else {
				closeOverlay();
			}
		}
	});

	usePaste((event) => {
		const current = stateRef.current;
		const rawText = new TextDecoder().decode(event.bytes);
		if (current.noteField !== null) {
			const note = current.noteField;
			patch((prev) => ({
				...prev,
				noteField: {
					...note,
					text: `${note.text}${singleLineText(rawText)}`.slice(0, 2000),
					error: null,
				},
			}));
			return;
		}
		if (current.overlay.kind === "palette") {
			const overlay = current.overlay;
			patch((prev) => ({
				...prev,
				overlay: {
					...overlay,
					query: `${overlay.query}${singleLineText(rawText)}`,
					selected: 0,
				},
			}));
			return;
		}
		if (current.form.kind === "new_session" && current.form.field === "title") {
			formEditText("title", `${current.form.title}${singleLineText(rawText)}`);
			return;
		}
		if (current.form.kind === "register_project") {
			const field = current.form.field;
			const value = field === "name" ? current.form.name : current.form.rootPath;
			formEditText(field, `${value}${singleLineText(rawText).replaceAll(" ", "")}`);
			return;
		}
		if (
			current.mode === "TERM" &&
			current.focus === "terminal" &&
			current.terminal.open &&
			current.overlay.kind === "none" &&
			current.form.kind === "none" &&
			current.noteField === null
		) {
			updateTerminal({
				input: `${current.terminal.input}${terminalPasteText(rawText)}`.slice(0, 20000),
				status: null,
			});
			return;
		}
		if (current.mode !== "INSERT" || current.focus !== "chat" || current.overlay.kind !== "none") {
			return;
		}
		composerRef.current?.insertText(rawText);
	});

	const leaderLabels: Readonly<Record<string, string>> = {
		focus_sessions: "Sessions",
		focus_projects: "Projects",
		open_board: "Board (Todos)",
		focus_chat: "Focar Chat",
		focus_editor: "Focar Editor",
		select_model: "Trocar Modelo / Modo",
		toggle_terminal: "Terminal da Worktree",
		next_attention: "Próx. sessão pendente (]a)",
		handoff: "Handoff (nova sessão limpa)",
		toggle_smart_zone: "Colapsar/Expandir 🧠",
		cycle_left_sidebar: "Alternar sidebar esquerda",
		toggle_right_sidebar: "Alternar sidebar direita",
		command_bar: "Command Palette",
		focus_approvals: "Needs You",
		focus_files: "Files",
		open_diff: "Diff",
		open_limits: "Limits",
		center_chat: "Chat",
		center_board: "Board",
		center_editor: "Editor",
	};
	const leaderHelp = useMemo(
		() =>
			Object.entries(keymap.leader ?? {})
				.filter(([, chords]) => chords.length > 0)
				.map(([action, chords]) => ({
					action,
					chord: chords[0] ?? "",
					label: leaderLabels[action] ?? action,
				})),
		[keymap],
	);
	const leaderUi = state.config?.ui?.leaderUi ?? "both";

	const stateSnapshot: CockpitState = {
		...state,
		now: now(),
	};

	const actions: CockpitController["actions"] = {
		setDraft: (text) => patch((current) => ({ ...current, draft: text })),
		submitDraft,
		abortActive,
		quit,
		setMode,
		setFocus,
		selectSession,
		selectProjectContext,
		setCenterTab,
		setRightTab,
		toggleLeftSidebar,
		cycleLeftSidebar,
		toggleRightSidebar,
		setLeftWidth,
		setRightWidth,
		openOverlay,
		closeOverlay,
		setStatusMessage,
		triggerHandoff,
		openModelPicker,
		toggleSmartZone,
		handleSessionEvent,
		handleDaemonEvent,
		handleApprovalEvent,
		onQuit: quit,
	};

	return {
		state: stateSnapshot,
		actions,
		width: dimensions.width,
		height: dimensions.height,
		composerRef,
		paletteScopes,
		paletteItems: paletteCatalog,
		paletteVisibleItems,
		leaderHelp,
		leaderUi,
	};
}

function formatConfigError(config: ConfigView): string {
	const first = config.errors[0];
	if (first === undefined) {
		return "";
	}
	const key = first.key === undefined ? "" : ` ${first.key}`;
	const line = first.line === undefined ? "" : ` (linha ${first.line})`;
	return `config.toml inválido:${key} - ${first.message}${line}`;
}

export function applyStoredPatch(
	stored: StoredUiState,
	patch: Partial<StoredUiState>,
): StoredUiState {
	return { ...stored, ...patch };
}
