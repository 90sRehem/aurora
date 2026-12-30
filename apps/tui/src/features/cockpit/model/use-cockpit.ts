// external: daemon HTTP and SSE streams, terminal keyboard/paste/resize, and tui-state.json
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useKeyboard, usePaste, useTerminalDimensions } from "@opentui/react";
import type { TextareaRenderable } from "@opentui/core";
import {
	sanitizeDisplay,
	chordFromKeyEvent,
	layoutFor,
	resolveKeymap,
	KEYBIND_SCOPES,
	type KeybindMap,
	type KeybindScope,
} from "@aurora/domain";
import type { ConfigView, Entry, Session, Turn } from "@aurora/contracts";
import {
	ApiRequestError,
	createHttpAuroraClient,
	requestId,
	type AuroraClient,
} from "../../../shared/api";
import { readUiState, writeUiState, type StoredUiState } from "../../../shared/state-file";
import type { CockpitController, CockpitState, CockpitOverlay } from "./types";
import type { FocusPane, RightTab, ShellMode } from "./types-enums";

export type ReconnectTarget = {
	readonly baseUrl: string;
	readonly token: string;
	readonly instanceId?: string | null;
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
};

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
	const { onQuit } = options;
	const onError = options.onError;
	const initialCwd = options.initialCwd;
	const statePath = options.statePath;
	const writeState = options.writeState;
	const rediscover = options.rediscover;
	const createClient =
		options.createClient ??
		((target: ReconnectTarget) =>
			createHttpAuroraClient({ baseUrl: target.baseUrl, token: target.token }));
	const now = options.now ?? (() => Date.now());
	const dimensions = useTerminalDimensions();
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
		if (reconnectTimerRef.current !== null) {
			clearTimeout(reconnectTimerRef.current);
			reconnectTimerRef.current = null;
		}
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
				const created = await client.createSession({ cwd: initialCwd });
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
	}, [client, initialCwd, setStatusMessage]);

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
				case "toggle_section":
				case "new_session":
				case "register_project":
					setStatusMessage(null);
					return;
				default:
					runLeaderAction(action);
			}
		},
		[
			abortActive,
			adjustSidebar,
			cycleLeftSidebar,
			quit,
			runLeaderAction,
			setStatusMessage,
			setStored,
			submitDraft,
			toggleRightSidebar,
			toggleSettle,
		],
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
									: current.focus === "sessions" || current.focus === "projects"
										? "navigation"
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
