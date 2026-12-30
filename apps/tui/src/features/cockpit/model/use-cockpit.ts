// external: daemon HTTP and SSE streams, terminal keyboard/paste/resize, and tui-state.json
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useKeyboard, usePaste, useTerminalDimensions } from "@opentui/react";
import type { TextareaRenderable } from "@opentui/core";
import {
	sanitizeDisplay,
	chordFromKeyEvent,
	resolveKeymap,
	KEYBIND_SCOPES,
	type KeybindMap,
	type KeybindScope,
} from "@aurora/domain";
import type { ConfigView, Entry, Session, Turn } from "@aurora/contracts";
import {
	ApiRequestError,
	requestId,
	type AuroraClient,
} from "../../../shared/api";
import { readUiState, writeUiState, type StoredUiState } from "../../../shared/state-file";
import type { CockpitController, CockpitState, CockpitOverlay } from "./types";
import type { FocusPane, RightTab, ShellMode } from "./types-enums";

export type CockpitOptions = {
	readonly client: AuroraClient;
	readonly initialCwd: string;
	readonly statePath: string | null;
	readonly initialState?: StoredUiState;
	readonly onQuit: () => void;
	readonly onError?: (error: unknown) => void;
	readonly writeState?: (path: string, state: StoredUiState) => void;
	readonly now?: () => number;
};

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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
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
	const { client, onQuit } = options;
	const now = options.now ?? (() => Date.now());
	const dimensions = useTerminalDimensions();
	const composerRef = useRef<TextareaRenderable | null>(null);
	const initialStored = options.initialState ?? (options.statePath === null ? readUiState("") : readUiState(options.statePath));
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
		connected: true,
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

	const patch = useCallback((updater: (current: CockpitState) => CockpitState) => {
		setState((current) => updater(current));
	}, []);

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
		(sessionId: string, event: { readonly event: string; readonly data: unknown }) => {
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
				setState((current) => ({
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
				}));
				return;
			}
			if (event.event === "entry" && isRecord(data)) {
				const entry = data as unknown as Entry;
				setState((current) => {
					const nextFragment =
						current.fragment !== null &&
						entry.turnId === current.fragment.turnId &&
						entry.role === "assistant" &&
						entry.kind === "message" &&
						!entry.partial
							? null
							: current.fragment;
					return {
						...current,
						entries: replaceEntry(current.entries, entry),
						fragment: nextFragment,
						lastSeq: Math.max(current.lastSeq, entry.seq),
					};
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
		(event: { readonly event: string; readonly data: unknown }) => {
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
					return {
						...current,
						config: config ?? current.config,
						sessions,
						activeSessionId: activeId,
						connected: true,
						banner: config !== null && config.errors.length > 0 ? formatConfigError(config) : null,
					};
				});
				return;
			}
			if (event.event === "config" && isRecord(data)) {
				const config = data as unknown as ConfigView;
				setState((current) => ({
					...current,
					config,
					banner: config.errors.length > 0 ? formatConfigError(config) : null,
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
		[],
	);

	const applyApprovalEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown }) => {
			const data = event.data;
			if (event.event === "snapshot" && isRecord(data)) {
				const approvals = Array.isArray(data.approvals) ? data.approvals : [];
				setState((current) => ({ ...current, approvals: approvals as CockpitState["approvals"] }));
				return;
			}
			if (event.event === "approval_created" && isRecord(data)) {
				setState((current) => {
					const id = typeof data.id === "string" ? data.id : "";
					if (current.approvals.some((approval) => approval.id === id)) {
						return current;
					}
					return { ...current, approvals: [...current.approvals, data as unknown as CockpitState["approvals"][number]] };
				});
				return;
			}
			if (event.event === "approval_resolved" && isRecord(data)) {
				const id = typeof data.id === "string" ? data.id : "";
				setState((current) => ({
					...current,
					approvals: current.approvals.filter((approval) => approval.id !== id),
				}));
			}
		},
		[],
	);

	const handleSessionEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown }) => {
			const sessionId = stateRef.current.activeSessionId;
			if (sessionId !== null) {
				applySessionEvent(sessionId, event);
			}
		},
		[applySessionEvent],
	);

	const handleDaemonEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown }) => {
			applyDaemonEvent(event);
		},
		[applyDaemonEvent],
	);

	const handleApprovalEvent = useCallback(
		(event: { readonly event: string; readonly data: unknown }) => {
			applyApprovalEvent(event);
		},
		[applyApprovalEvent],
	);

	const bootedRef = useRef(false);
	useEffect(() => {
		if (bootedRef.current) {
			return;
		}
		bootedRef.current = true;
		let cancelled = false;
		async function boot(): Promise<void> {
			try {
				const [config, sessions, projects, approvals] = await Promise.all([
					client.getConfig(),
					client.getSessions(),
					client.getProjects(),
					client.getApprovals().catch(() => ({ approvals: [], pendingCount: 0, rev: 0 })),
				]);
				if (cancelled) {
					return;
				}
				const stored = stateRef.current.stored;
				const active = firstOpenSession(sessions, stored.activeSessionId);
				setState((current) => ({
					...current,
					booted: true,
					config,
					sessions,
					projects,
					approvals: approvals.approvals,
					activeSessionId: active?.id ?? null,
					activeProjectId: active?.projectId ?? null,
					mode: "INSERT",
					focus: "chat",
					banner: config.errors.length > 0 ? formatConfigError(config) : null,
					stored: { ...current.stored, activeSessionId: active?.id ?? null },
				}));
			} catch (error) {
				if (cancelled) {
					return;
				}
				options.onError?.(error);
				setState((current) => ({
					...current,
					booted: true,
					connected: false,
					statusMessage: `erro: ${sanitizeDisplay(errorCodeOf(error))}`,
				}));
			}
		}
		void boot();
		return () => {
			cancelled = true;
		};
	}, [client, options]);

	useEffect(() => {
		const activeId = state.activeSessionId;
		abortControllerRef.current?.abort();
		if (activeId === null) {
			return;
		}
		const controller = new AbortController();
		abortControllerRef.current = controller;
		const run = async (): Promise<void> => {
			try {
				await client.openSessionEvents(
					activeId,
					null,
					(event) => {
						if (!controller.signal.aborted) {
							applySessionEvent(activeId, event);
						}
					},
					controller.signal,
				);
			} catch (error) {
				if (!controller.signal.aborted) {
					options.onError?.(error);
				}
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, state.activeSessionId, applySessionEvent, options]);

	useEffect(() => {
		const controller = new AbortController();
		approvalControllerRef.current = controller;
		const run = async (): Promise<void> => {
			try {
				await client.openApprovalEvents(
					(event) => {
						if (!controller.signal.aborted) applyApprovalEvent(event);
					},
					controller.signal,
				);
			} catch (error) {
				if (!controller.signal.aborted) options.onError?.(error);
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, applyApprovalEvent, options]);

	useEffect(() => {
		if (!state.booted) {
			return;
		}
		const controller = new AbortController();
		daemonControllerRef.current = controller;
		const run = async (): Promise<void> => {
			try {
				await client.openDaemonEvents(
					(event) => {
						if (!controller.signal.aborted) applyDaemonEvent(event);
					},
					controller.signal,
				);
			} catch (error) {
				if (!controller.signal.aborted) options.onError?.(error);
			}
		};
		void run();
		return () => {
			controller.abort();
		};
	}, [client, state.booted, applyDaemonEvent, options]);

	useEffect(() => {
		if (!state.booted || options.statePath === null) {
			return;
		}
		const path = options.statePath;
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
		const writer = options.writeState ?? writeUiState;
		const timer = setTimeout(() => {
			try {
				writer(path, stored);
			} catch (error) {
				options.onError?.(error);
			}
		}, 120);
		return () => {
			clearTimeout(timer);
		};
	}, [options, state.booted, state.stored, state.activeSessionId, state.centerTab, state.rightTab]);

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

	const quit = useCallback(() => {
		if (quitRef.current) {
			return;
		}
		quitRef.current = true;
		abortControllerRef.current?.abort();
		approvalControllerRef.current?.abort();
		daemonControllerRef.current?.abort();
		onQuit();
	}, [onQuit]);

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
				const created = await client.createSession({ cwd: options.initialCwd });
				sessionId = created.id;
				setState((prev) => ({
					...prev,
					sessions: replaceSession(prev.sessions, created),
					activeSessionId: created.id,
					activeProjectId: created.projectId,
				}));
			}
			const receipt = await client.sendMessage(sessionId, {
				requestId: requestId("msg"),
				content,
			});
			setState((prev) => ({
				...prev,
				activeSessionId: sessionId,
				draft: "",
				composerRevision: prev.composerRevision + 1,
				sessions: prev.sessions.map((session) =>
					session.id === sessionId
						? { ...session, activeTurnId: session.activeTurnId ?? receipt.turnId }
						: session,
				),
				statusMessage: null,
			}));
		} catch (error) {
			const code = sanitizeDisplay(errorCodeOf(error));
			const disconnected = error instanceof ApiRequestError && error.status === 0;
			setState((prev) => ({
				...prev,
				draft: content,
				statusMessage: disconnected ? "sem conexão - mensagem não enviada" : `erro: ${code}`,
			}));
		}
	}, [client, options.initialCwd, setStatusMessage]);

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

	const selectSession = useCallback(
		(id: string) => {
			const session = stateRef.current.sessions.find((candidate) => candidate.id === id);
			if (session === undefined) {
				return;
			}
			setState((current) => ({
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
				stored: { ...current.stored, activeSessionId: id },
			}));
		},
		[],
	);

	const selectProjectContext = useCallback(
		(id: string | null) => {
			setState((current) => ({ ...current, activeProjectId: id, centerTab: "board" }));
		},
		[],
	);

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
		setStored((stored) => {
			const next =
				stored.left.mode === "expanded"
					? "rail"
					: stored.left.mode === "rail"
						? "hidden"
						: "expanded";
			return { ...stored, left: { ...stored.left, mode: next } };
		});
	}, [setStored]);

	const toggleLeftSidebar = useCallback(() => {
		cycleLeftSidebar();
	}, [cycleLeftSidebar]);

	const toggleRightSidebar = useCallback(() => {
		setStored((stored) => ({
			...stored,
			right: { ...stored.right, mode: stored.right.mode === "hidden" ? "expanded" : "hidden" },
		}));
	}, [setStored]);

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

	const runLeaderAction = useCallback(
		(action: string) => {
			switch (action) {
				case "toggle_left_sidebar":
				case "cycle_left_sidebar":
					cycleLeftSidebar();
					return;
				case "toggle_right_sidebar":
					toggleRightSidebar();
					return;
				case "focus_chat":
				case "center_chat":
					setState((current) => ({
						...current,
						centerTab: "chat",
						focus: "chat",
						mode: "INSERT",
						overlay: { kind: "none" },
					}));
					return;
				case "focus_approvals":
					setState((current) => ({
						...current,
						rightTab: "needs",
						focus: "needs",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "focus_files":
					setState((current) => ({
						...current,
						rightTab: "files",
						focus: "files",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "open_diff":
					setState((current) => ({
						...current,
						rightTab: "diff",
						focus: "diff",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "open_limits":
					setState((current) => ({
						...current,
						rightTab: "limits",
						focus: "limits",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
					return;
				case "center_board":
				case "open_board":
					setState((current) => ({
						...current,
						centerTab: "board",
						focus: "board",
						mode: "NORMAL",
						overlay: { kind: "none" },
					}));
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
					setStatusMessage("modelo: em breve");
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "toggle_terminal":
					setStatusMessage("terminal da worktree: em breve");
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "handoff":
					setStatusMessage("handoff indisponível");
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "next_attention":
					setStatusMessage("nenhuma sessão pendente");
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				case "toggle_smart_zone":
					setStored((stored) => ({ ...stored, smartZoneCollapsed: !stored.smartZoneCollapsed }));
					return;
				case "command_bar":
					setStatusMessage("paleta: em breve");
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
					return;
				default:
					patch((current) => ({ ...current, overlay: { kind: "none" } }));
			}
		},
		[cycleLeftSidebar, patch, setStatusMessage, setStored, toggleRightSidebar],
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
					setStatusMessage("nada em execução para direcionar");
					return;
				case "focus_approvals":
					setState((current) => ({
						...current,
						rightTab: "needs",
						focus: "needs",
						mode: "NORMAL",
					}));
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
					setStatusMessage("paleta: em breve");
					return;
				case "select_model":
					setStatusMessage("modelo: em breve");
					return;
				case "toggle_terminal":
					setStatusMessage("terminal da worktree: em breve");
					return;
				default:
					runLeaderAction(action);
			}
		},
		[abortActive, cycleLeftSidebar, quit, runLeaderAction, setStatusMessage, submitDraft, toggleRightSidebar],
	);

	useKeyboard((key) => {
		if (key.eventType === "release") {
			return;
		}
		const current = stateRef.current;
		const chord = chordFromKeyEvent(key);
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
					runLeaderAction(action);
					return;
				}
			}
			closeOverlay();
			return;
		}
		if (current.form.kind !== "none") {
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
		if (scopedActions.length > 0) {
			const onlyCommandBar =
				focusScope === "board" && scopedActions.includes("filter");
			if (onlyCommandBar) {
				key.preventDefault();
				key.stopPropagation();
				setStatusMessage("filtro do board");
				return;
			}
			const action = scopedActions[0];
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
			closeOverlay();
		}
	});

	usePaste((event) => {
		const current = stateRef.current;
		if (current.mode !== "INSERT" || current.focus !== "chat" || current.overlay.kind !== "none") {
			return;
		}
		const text = new TextDecoder().decode(event.bytes);
		composerRef.current?.insertText(text);
	});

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
