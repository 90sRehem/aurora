import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import {
	DEFAULT_SESSION_MODEL,
	DEFAULT_SESSION_THINKING_LEVEL,
	AbortRequestSchema as abortRequestSchema,
	CreateSessionRequestSchema as createSessionSchema,
	ForkRequestSchema as forkRequestSchema,
	UpdateSessionRequestSchema as updateSessionSchema,
	SendMessageRequestSchema as sendMessageSchema,
	EntryPayloadSchemaByKind,
	RESERVED_ENTRY_KINDS,
	SESSION_MODEL_REF_PATTERN,
	type CreateSessionRequest,
	type Entry,
	type EntryKind,
	type EntryPayload,
	type EntryRole,
	type ForkRequest,
	type MessageMode,
	type MessageReceipt,
	type Session as SessionDto,
	type ToolStatus,
	type Turn as TurnDto,
	type TurnErrorReason,
	type UpdateSessionRequest,
} from "@aurora/contracts";
import type { Authority } from "../../entities/authority";
import type { ProjectRepository } from "../../entities/project";
import {
	appendSessionEntry,
	bumpSessionRev,
	countActiveSessionRows,
	countUserEntriesInTurnBefore,
	findActiveTurn,
	findEntryByExecKey,
	findEntryByExecutorRef,
	findEntryByRequestId,
	findEntryBySeq,
	findFirstUserEntryForTurn,
	findLatestEntryForTurn,
	findSessionById,
	findTurnById,
	insertEntryAtSeq,
	insertSession,
	insertTurn,
	linkPartialEntryExecutorRef,
	linkUserEntryExecutorRef,
	listAllEntries,
	listQueuedTurns,
	listSessions as listSessionRecords,
	listTurns,
	listTurnsByStatus,
	maxEntrySeq,
	nextEntryAfter,
	updateSession,
	updateTurn,
	type SessionEntryRecord,
	type SessionRecord,
	type SessionTurnRecord,
} from "../../entities/session";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { newPrefixedId } from "../../shared/ids";
import type { ProviderExecutor, ExecutorEntryInput, ExecutorEntryPart, ExecutorSettle, TurnSink } from "../../shared/provider-executor";
import type { Redactor } from "../../shared/redaction";
import {
	createSseHub,
	jsonSseFrame,
	rawSseFrame,
	type SseFrame,
	type SseHub,
	type SseInitialSource,
	type SsePublishedEvent,
} from "../../shared/sse";
import type { EffectContext } from "../../shared/effect-context";
import { unitOfWork, type Store, type TxScope } from "../../shared/store";

export type PiSessionLogger = (line: string) => void;

export type PiSessionServiceDeps = {
	readonly store: Store;
	readonly authority: Authority;
	readonly projectRepository: ProjectRepository;
	readonly executor: ProviderExecutor;
	readonly redaction: Redactor;
	readonly heartbeatMs?: number;
	readonly shutdownSignal?: AbortSignal;
	readonly now?: () => Date;
	readonly logger?: PiSessionLogger;
};

export type SendMessageResult = {
	readonly status: number;
	readonly receipt: MessageReceipt;
};

type ToolState = {
	readonly turnId: string;
	readonly callId: string;
	readonly name: string;
	readonly status: ToolStatus;
	readonly approvalId: string | null;
	readonly rev: number;
};

type RuntimeState = {
	activeTurnId: string | null;
	fragmentRaw: string;
	fragmentPublished: string;
	fragmentRev: number;
	sawFragment: boolean;
	readonly toolStates: Map<string, ToolState>;
	transientRev: number;
	readonly acceptedStatus: Map<string, "running" | "queued" | "refused">;
	readonly errorDetail: Map<string, string>;
};

type SessionSnapshot = {
	readonly session: SessionRecord;
	readonly dto: SessionDto;
	readonly headSeq: number;
	readonly turns: readonly SessionTurnRecord[];
	readonly activeTurnId: string | null;
	readonly readRev: number;
	readonly fragment: { readonly turnId: string; readonly text: string; readonly rev: number } | null;
	readonly toolStates: readonly ToolState[];
};

type ProjectedPart = {
	readonly role: EntryRole;
	readonly kind: EntryKind;
	readonly partial: boolean;
	readonly payloadJson: string;
};

type SessionWriteResult = {
	readonly turn: SessionTurnRecord | null;
	readonly turnRev: number;
	readonly entries: readonly SessionEntryRecord[];
	readonly sessionRev: number;
	readonly extraTurns?: readonly SessionTurnRecord[];
};

export type PiSessionService = {
	createSession(input: CreateSessionRequest): SessionDto;
	listSessions(): readonly SessionDto[];
	updateSession(id: string, input: UpdateSessionRequest): SessionDto;
	sendMessage(id: string, input: {
		readonly requestId: string;
		readonly content: string;
		readonly mode?: MessageMode;
		readonly turnId?: string;
	}): Promise<SendMessageResult>;
	openSessionEvents(sessionId: string, url: URL, requestSignal?: AbortSignal): Response;
	abortSession(id: string): Promise<{ readonly aborted: true }>;
	closeSession(id: string): Promise<SessionDto>;
	forkSession(id: string, input?: ForkRequest): Promise<SessionDto>;
	reconcileRecovering(executorToUse: ProviderExecutor): Promise<void>;
	handleExecutorUnavailable(): void;
	fence(): void;
	closeStreams(): void;
	countActiveSessions(): number;
	hub: SseHub;
	closeExecutor(deadlineMs: number): Promise<void>;
};

function isoNow(now: () => Date): string {
	return now().toISOString();
}

function toSessionDto(session: SessionRecord, headSeq: number, activeTurnId: string | null): SessionDto {
	return {
		id: session.id,
		projectId: session.projectId,
		cwd: session.cwd,
		title: session.title,
		modelRef: session.modelRef,
		thinkingLevel: session.thinkingLevel,
		permissionMode: session.permissionMode,
		status: session.status,
		executorState: session.executorState,
		forkedFromSessionId: session.forkedFromSessionId,
		forkedAtSeq: session.forkedAtSeq,
		headSeq,
		activeTurnId,
		lastActiveAt: session.lastActiveAt,
		createdAt: session.createdAt,
		closedAt: session.closedAt,
	};
}

function toTurnDto(turn: SessionTurnRecord): TurnDto {
	let usage: unknown = null;
	if (turn.usageJson !== null) {
		try {
			usage = JSON.parse(turn.usageJson) as unknown;
		} catch {
			usage = null;
		}
	}
	return {
		id: turn.id,
		sessionId: turn.sessionId,
		status: turn.status,
		modelRef: turn.modelRef,
		thinkingLevel: turn.thinkingLevel,
		providerCalls: turn.providerCalls,
		errorReason: turn.errorReason,
		usage,
		rev: turn.rev,
		createdAt: turn.createdAt,
		startedAt: turn.startedAt,
		finishedAt: turn.finishedAt,
	};
}

function toEntryDto(entry: SessionEntryRecord): Entry {
	let payload: unknown = {};
	try {
		payload = JSON.parse(entry.payloadJson) as unknown;
	} catch {
		payload = {};
	}
	return {
		seq: entry.seq,
		turnId: entry.turnId,
		role: entry.role,
		kind: entry.kind,
		partial: entry.partial,
		payload: payload as EntryPayload,
		createdAt: entry.createdAt,
	};
}

function sessionNotFound(): AppError {
	return new AppError("session_not_found", "The session was not found.", 404);
}

function normalizeCwd(raw: string): string {
	try {
		if (!raw.startsWith("/")) {
			throw new Error("not absolute");
		}
		const resolved = realpathSync(raw);
		const stats = statSync(resolved);
		if (!stats.isDirectory()) {
			throw new Error("not directory");
		}
		return resolved;
	} catch {
		throw new AppError(
			"invalid_session_cwd",
			"The session working directory is invalid.",
			400,
		);
	}
}

function titleFromContent(redactedContent: string): string {
	const firstLine = redactedContent.split(/\r?\n/)[0] ?? "";
	const trimmed = firstLine.trim();
	const characters = Array.from(trimmed);
	return characters.slice(0, 80).join("");
}

function providerOf(modelRef: string): string {
	return modelRef.split("/")[0] ?? modelRef;
}

function payloadTextOf(entry: SessionEntryRecord): string {
	try {
		const payload = JSON.parse(entry.payloadJson) as { text?: unknown };
		return typeof payload.text === "string" ? payload.text : "";
	} catch {
		return "";
	}
}


function queuedTurnNoticeText(failure: { readonly code: string; readonly detail: string }, provider: string): string {
	if (failure.code === "provider_auth_expired") {
		return `Your Pi login for ${provider} has expired. Run \`pi\` and sign in again, then resend.`;
	}
	return `Nothing was sent: ${failure.detail}.`;
}

function isSafeForkCut(
	cut: number,
	entries: readonly SessionEntryRecord[],
	turns: readonly SessionTurnRecord[],
): boolean {
	const bounds = new Map<string, { min: number; max: number }>();
	for (const entry of entries) {
		if (entry.turnId === null) {
			continue;
		}
		const existing = bounds.get(entry.turnId);
		if (existing === undefined) {
			bounds.set(entry.turnId, { min: entry.seq, max: entry.seq });
		} else {
			existing.min = Math.min(existing.min, entry.seq);
			existing.max = Math.max(existing.max, entry.seq);
		}
	}
	for (const [turnId, bound] of bounds) {
		if (bound.min > cut) {
			continue;
		}
		const turn = turns.find((candidate) => candidate.id === turnId);
		const terminal =
			turn !== undefined &&
			(turn.status === "confirmed" ||
				turn.status === "interrupted" ||
				turn.status === "refused");
		if (!terminal) {
			return false;
		}
		if (bound.max > cut) {
			return false;
		}
	}
	return true;
}

function sessionKey(sessionId: string): string {
	return `session:${sessionId}`;
}

function settleFailureText(errorReason: TurnErrorReason, modelRef: string): { code: string; text: string } {
	if (errorReason === "provider_auth_expired") {
		return {
			code: "provider_auth_expired",
			text: `Your Pi login for ${providerOf(modelRef)} has expired. Run \`pi\` and sign in again, then resend.`,
		};
	}
	if (errorReason === "executor_lost") {
		return {
			code: "executor_lost",
			text: "The executor was lost; nothing was resent.",
		};
	}
	if (errorReason === "aborted") {
		return { code: "aborted", text: "The turn was aborted; nothing was resent." };
	}
	return { code: "provider_failed", text: "The turn failed; nothing was resent." };
}

function parseCursor(values: readonly string[] | null, headSeq: number): { kind: "resync" } | { kind: "after"; after: number } {
	if (values === null || values.length !== 1) {
		return { kind: "resync" };
	}
	const raw = values[0] ?? "";
	if (!/^(?:0|[1-9][0-9]{0,14})$/.test(raw)) {
		return { kind: "resync" };
	}
	const after = Number(raw);
	if (!Number.isSafeInteger(after) || after > headSeq) {
		return { kind: "resync" };
	}
	return { kind: "after", after };
}

function appendProjectedPartsInTx(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	turnId: string,
	executorEntryId: string,
	projects: readonly ProjectedPart[],
	startIndex: number,
	createdAt: string,
	minRev: number,
): SessionEntryRecord[] {
	const appended: SessionEntryRecord[] = [];
	for (let index = startIndex; index < projects.length; index += 1) {
		const projected = projects[index];
		if (projected === undefined) {
			continue;
		}
		const executorRef = `${executorEntryId}:${index}`;
		if (findEntryByExecutorRef(tx, sessionId, executorRef) !== null) {
			continue;
		}
		const result = appendSessionEntry(ctx, tx, {
			sessionId,
			turnId,
			role: projected.role,
			kind: projected.kind,
			partial: projected.partial,
			payloadJson: projected.payloadJson,
			executorRef,
			createdAt,
			minRev,
		});
		appended.push(result.entry);
	}
	return appended;
}

export function createPiSessionService(deps: PiSessionServiceDeps): PiSessionService {
	const { store, authority, projectRepository, executor, redaction } = deps;
	const now = deps.now ?? (() => new Date());
	const logger = deps.logger ?? (() => {});
	const hub = createSseHub({
		redactor: redaction,
		heartbeatMs: deps.heartbeatMs,
	});
	const runtimes = new Map<string, RuntimeState>();
	const turnSessions = new Map<string, string>();
	const locks = new Map<string, Promise<void>>();
	const pendingSteers = new Map<
		string,
		{ readonly sessionId: string; readonly turnId: string; readonly content: string; readonly requestId: string }
	>();
	let fenced = false;

	function shutdownRequested(): boolean {
		return fenced || deps.shutdownSignal?.aborted === true;
	}

	function logLine(line: string): void {
		logger(sanitizeMessage(redaction.redact(line)));
	}

	function runtimeFor(sessionId: string): RuntimeState {
		const existing = runtimes.get(sessionId);
		if (existing !== undefined) {
			return existing;
		}
		const created: RuntimeState = {
			activeTurnId: null,
			fragmentRaw: "",
			fragmentPublished: "",
			fragmentRev: 0,
			sawFragment: false,
			toolStates: new Map(),
			transientRev: 0,
			acceptedStatus: new Map(),
			errorDetail: new Map(),
		};
		runtimes.set(sessionId, created);
		return created;
	}

	function touchRuntimeRev(sessionId: string, rev: number): void {
		const runtime = runtimeFor(sessionId);
		runtime.transientRev = Math.max(runtime.transientRev, rev);
	}

	function nextTransientRev(sessionId: string): number {
		const runtime = runtimeFor(sessionId);
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		const stored = session?.rev ?? 0;
		runtime.transientRev = Math.max(runtime.transientRev, stored) + 1;
		return runtime.transientRev;
	}

	async function withSessionLock<T>(sessionId: string, fn: () => Promise<T> | T): Promise<T> {
		const previous = locks.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = previous.then(() => current);
		locks.set(sessionId, tail);
		await previous;
		try {
			return await fn();
		} finally {
			release();
			if (locks.get(sessionId) === tail) {
				locks.delete(sessionId);
			}
		}
	}

	async function awaitExecutorReady(): Promise<void> {
		if (shutdownRequested()) {
			throw new AppError("daemon_stopping", "The daemon is stopping.", 503);
		}
		const controller = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, 5000);
		const onShutdown = (): void => {
			controller.abort();
		};
		deps.shutdownSignal?.addEventListener("abort", onShutdown, { once: true });
		const aborted = new Promise<never>((_resolve, reject) => {
			const rejectAborted = (): void => {
				reject(new AppError("aborted_wait", "Waiting for the executor was cancelled.", 503));
			};
			if (controller.signal.aborted) {
				rejectAborted();
				return;
			}
			controller.signal.addEventListener("abort", rejectAborted, { once: true });
		});
		try {
			await Promise.race([executor.ready(controller.signal), aborted]);
		} catch (error) {
			if (shutdownRequested()) {
				throw new AppError("daemon_stopping", "The daemon is stopping.", 503);
			}
			const code =
				typeof error === "object" && error !== null && "code" in error
					? String((error as { code?: unknown }).code)
					: "";
			if (code === "executor_unavailable") {
				throw new AppError("executor_unavailable", "The executor is unavailable.", 503);
			}
			throw new AppError(
				"executor_starting",
				timedOut ? "The executor is still starting." : "The executor is starting.",
				503,
			);
		} finally {
			clearTimeout(timer);
			deps.shutdownSignal?.removeEventListener("abort", onShutdown);
		}
	}

	function publish(sessionId: string, event: SsePublishedEvent): void {
		if (event.rev !== undefined) {
			touchRuntimeRev(sessionId, event.rev);
		}
		hub.publish(sessionKey(sessionId), event);
	}

	function publishTurn(sessionId: string, turn: SessionTurnRecord): void {
		publish(sessionId, {
			event: "turn",
			data: toTurnDto(turn),
			rev: turn.rev,
		});
	}

	function publishEntry(sessionId: string, entry: SessionEntryRecord): void {
		publish(sessionId, {
			event: "entry",
			data: toEntryDto(entry),
			rev: entry.rev,
		});
	}

	function publishError(sessionId: string, turnId: string, code: string): void {
		const rev = nextTransientRev(sessionId);
		publish(sessionId, {
			event: "error",
			data: { turnId, code },
			rev,
		});
	}

	function projectPart(part: ExecutorEntryPart): ProjectedPart {
		if (RESERVED_ENTRY_KINDS.includes(part.kind)) {
			throw new AppError(
				"entry_kind_reserved",
				"This entry kind is reserved and has no writer in this feature.",
				400,
			);
		}
		const redactedPayload = redaction.redactValue(part.payload);
		const schema = EntryPayloadSchemaByKind[part.kind];
		const parsed = schema.safeParse(redactedPayload);
		if (!parsed.success) {
			throw new AppError(
				"invalid_request",
				"The entry payload is invalid.",
				400,
				{
					issues: parsed.error.issues.map((issue) => ({
						path: issue.path.map((item) => String(item)).join("."),
						message: sanitizeMessage(issue.message),
					})),
				},
			);
		}
		const payloadJson = JSON.stringify(parsed.data);
		if (Buffer.byteLength(payloadJson, "utf8") > 262144) {
			throw new AppError(
				"entry_payload_too_large",
				"The entry payload exceeds the 256 KiB limit.",
				400,
			);
		}
		return {
			role: part.role,
			kind: part.kind,
			partial: part.partial === true,
			payloadJson,
		};
	}

	function projectEntry(entry: ExecutorEntryInput): readonly ProjectedPart[] {
		return entry.parts.map((part) => projectPart(part));
	}

	function recordEntry(turnId: string, input: ExecutorEntryInput): void {
		if (fenced) {
			logLine(`late_callback_fenced: service fenced for turn ${turnId}`);
			return;
		}
		const sessionId = turnSessions.get(turnId);
		if (sessionId === undefined) {
			logLine(`late_callback_fenced: unknown turn ${turnId}`);
			return;
		}
		const current = unitOfWork(store, (tx) => findTurnById(tx, turnId));
		if (current === null) {
			logLine(`late_callback_fenced: missing turn ${turnId}`);
			return;
		}
		if (
			current.status === "confirmed" ||
			current.status === "interrupted" ||
			current.status === "refused"
		) {
			if (current.status === "interrupted" && input.parts.length > 0) {
				authority.run(
					"session.record",
					{ origin: "system", sessionId },
					(ctx, tx) => {
						linkPartialEntryExecutorRef(
							ctx,
							tx,
							sessionId,
							turnId,
							`${input.executorEntryId}:0`,
						);
					},
				);
			}
			logLine(`late_callback_fenced: turn ${turnId} is terminal`);
			return;
		}
		const projects = projectEntry(input);
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		const appended = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				if (input.execKey !== undefined) {
					const existing = findEntryByExecKey(tx, input.execKey);
					if (existing !== null) {
						linkUserEntryExecutorRef(
							ctx,
							tx,
							sessionId,
							input.execKey,
							`${input.executorEntryId}:0`,
						);
						return appendProjectedPartsInTx(
							ctx,
							tx,
							sessionId,
							turnId,
							input.executorEntryId,
							projects,
							1,
							createdAt,
							runtime.transientRev,
						);
					}
					const pending = pendingSteers.get(input.execKey);
					if (pending !== undefined) {
						const userPart = projects[0];
						const inserted = appendSessionEntry(ctx, tx, {
							sessionId: pending.sessionId,
							turnId: pending.turnId,
							role: userPart?.role ?? "user",
							kind: userPart?.kind ?? "message",
							partial: userPart?.partial ?? false,
							payloadJson: userPart?.payloadJson ?? JSON.stringify({ text: pending.content }),
							execKey: input.execKey,
							requestId: pending.requestId,
							executorRef: `${input.executorEntryId}:0`,
							createdAt,
							minRev: runtime.transientRev,
						});
						pendingSteers.delete(input.execKey);
						const rest = appendProjectedPartsInTx(
							ctx,
							tx,
							pending.sessionId,
							pending.turnId,
							input.executorEntryId,
							projects,
							1,
							createdAt,
							Math.max(runtime.transientRev, inserted.sessionRev),
						);
						return [inserted.entry, ...rest];
					}
				}
				return appendProjectedPartsInTx(
					ctx,
					tx,
					sessionId,
					turnId,
					input.executorEntryId,
					projects,
					0,
					createdAt,
					runtime.transientRev,
				);
			},
			undefined,
		);
		for (const entry of appended) {
			touchRuntimeRev(sessionId, entry.rev);
			publishEntry(sessionId, entry);
		}
	}

	function recordFragment(turnId: string, text: string): void {
		if (fenced) {
			logLine(`late_callback_fenced: service fenced for turn ${turnId}`);
			return;
		}
		const sessionId = turnSessions.get(turnId);
		if (sessionId === undefined) {
			logLine(`late_callback_fenced: unknown turn ${turnId}`);
			return;
		}
		const current = unitOfWork(store, (tx) => findTurnById(tx, turnId));
		if (current === null || current.status !== "running") {
			logLine(`late_callback_fenced: fragment for terminal turn ${turnId}`);
			return;
		}
		const runtime = runtimeFor(sessionId);
		const stream = redaction.redactStream(text);
		runtime.activeTurnId = turnId;
		runtime.fragmentRaw = text;
		runtime.fragmentPublished = stream.text;
		runtime.sawFragment = true;
		const rev = nextTransientRev(sessionId);
		runtime.fragmentRev = rev;
		publish(sessionId, {
			event: "fragment",
			data: { turnId, text: stream.text },
			rev,
		});
	}

	function recordTool(turnId: string, update: {
		readonly callId: string;
		readonly name: string;
		readonly status: ToolStatus;
		readonly gateRef?: string | null;
	}): void {
		if (fenced) {
			logLine(`late_callback_fenced: service fenced for turn ${turnId}`);
			return;
		}
		const sessionId = turnSessions.get(turnId);
		if (sessionId === undefined) {
			logLine(`late_callback_fenced: unknown turn ${turnId}`);
			return;
		}
		const current = unitOfWork(store, (tx) => findTurnById(tx, turnId));
		if (current === null || current.status !== "running") {
			logLine(`late_callback_fenced: tool for terminal turn ${turnId}`);
			return;
		}
		const runtime = runtimeFor(sessionId);
		const rev = nextTransientRev(sessionId);
		const state: ToolState = {
			turnId,
			callId: update.callId,
			name: update.name,
			status: update.status,
			approvalId: update.gateRef ?? null,
			rev,
		};
		runtime.toolStates.set(update.callId, state);
		publish(sessionId, {
			event: "tool",
			data: {
				turnId,
				callId: update.callId,
				name: update.name,
				status: update.status,
				approvalId: update.gateRef ?? null,
			},
			rev,
		});
	}

	function clearTurnRuntime(sessionId: string, turnId: string): void {
		const runtime = runtimeFor(sessionId);
		if (runtime.activeTurnId === turnId) {
			runtime.activeTurnId = null;
			runtime.fragmentRaw = "";
			runtime.fragmentPublished = "";
			runtime.fragmentRev = 0;
			runtime.sawFragment = false;
		}
		for (const [callId, state] of runtime.toolStates) {
			if (state.turnId === turnId) {
				runtime.toolStates.delete(callId);
			}
		}
	}

	function partialEntryProject(sessionId: string, _turnId: string): ProjectedPart | null {
		const runtime = runtimeFor(sessionId);
		if (!runtime.sawFragment) {
			return null;
		}
		const text = redaction.redact(runtime.fragmentRaw);
		const payloadJson = JSON.stringify({ text, partial: true });
		return {
			role: "assistant",
			kind: "interrupt",
			partial: true,
			payloadJson,
		};
	}

	function noticePart(code: string, text: string): ProjectedPart {
		const payloadJson = JSON.stringify({
			code: redaction.redact(code),
			text: redaction.redact(text),
		});
		return {
			role: "system",
			kind: "notice",
			partial: false,
			payloadJson,
		};
	}

	function applySettled(turnId: string, settle: ExecutorSettle): void {
		if (fenced) {
			logLine(`late_callback_fenced: service fenced for turn ${turnId}`);
			return;
		}
		const turn = unitOfWork(store, (tx) => findTurnById(tx, turnId));
		if (turn === null) {
			logLine(`late_callback_fenced: missing turn ${turnId}`);
			return;
		}
		if (
			turn.status === "confirmed" ||
			turn.status === "interrupted" ||
			turn.status === "refused"
		) {
			logLine(`late_callback_fenced: turn ${turnId} is terminal`);
			return;
		}
		const sessionId = turn.sessionId;
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (session === null) {
			return;
		}
		const runtime = runtimeFor(sessionId);
		const createdAt = isoNow(now);
		const minRev = runtime.transientRev;
		const modelRef = turn.modelRef;

		function applyConfirmed(): void {
			const projects = settle.kind === "confirmed" && settle.finalEntry !== undefined
				? projectEntry(settle.finalEntry)
				: [];
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				(ctx, tx): SessionWriteResult => {
					let entries: SessionEntryRecord[] = [];
					if (settle.kind === "confirmed" && settle.finalEntry !== undefined) {
						entries = appendProjectedPartsInTx(
							ctx,
							tx,
							sessionId,
							turnId,
							settle.finalEntry.executorEntryId,
							projects,
							0,
							createdAt,
							minRev,
						);
					}
					let finalExists = false;
					if (settle.kind === "confirmed" && settle.finalEntry !== undefined) {
						finalExists =
							findEntryByExecutorRef(
								tx,
								sessionId,
								`${settle.finalEntry.executorEntryId}:0`,
							) !== null;
					} else {
						finalExists =
							findLatestEntryForTurn(tx, sessionId, turnId, "assistant", "message") !== null;
					}
					if (!finalExists) {
						const partial = partialEntryProject(sessionId, turnId);
						const failureProjects: ProjectedPart[] = [];
						if (partial !== null) {
							failureProjects.push(partial);
						}
						failureProjects.push(
							noticePart("provider_failed", "The turn failed; nothing was resent."),
						);
						entries = [
							...entries,
							...appendProjectedPartsInTx(
								ctx,
								tx,
								sessionId,
								turnId,
								`interrupt:${turnId}`,
								failureProjects,
								0,
								createdAt,
								Math.max(minRev, entries[entries.length - 1]?.rev ?? 0),
							),
						];
						const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
						updateTurn(ctx, tx, turnId, {
							status: "interrupted",
							errorReason: "provider_failed",
							finishedAt: createdAt,
							rev: turnRev,
						});
						const updated = findTurnById(tx, turnId);
						return { turn: updated, turnRev, entries, sessionRev: turnRev };
					}
					const usageJson = settle.kind === "confirmed" && settle.usage !== undefined
						? JSON.stringify(redaction.redactValue(settle.usage))
						: null;
					const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
					updateTurn(ctx, tx, turnId, {
						status: "confirmed",
						errorReason: null,
						finishedAt: createdAt,
						usageJson,
						rev: turnRev,
					});
					const updated = findTurnById(tx, turnId);
					return { turn: updated, turnRev, entries, sessionRev: turnRev };
				},
				undefined,
			);
			for (const entry of outcome.entries) {
				publishEntry(sessionId, entry);
			}
			if (outcome.turn !== null) {
				publishTurn(sessionId, outcome.turn);
			}
			clearTurnRuntime(sessionId, turnId);
			runtime.acceptedStatus.delete(turnId);
			if (outcome.turn?.status === "interrupted") {
				publishError(sessionId, turnId, "provider_failed");
				runtime.errorDetail.set(turnId, "provider_failed");
			} else {
				void promoteQueued(sessionId).catch((error: unknown) => {
					logLine(
						`promote_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
		}

		function applyFailure(errorReason: TurnErrorReason): void {
			const failure = settleFailureText(errorReason, modelRef);
			const partial = partialEntryProject(sessionId, turnId);
			const projects: ProjectedPart[] = [];
			if (partial !== null) {
				projects.push(partial);
			}
			projects.push(noticePart(failure.code, failure.text));
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				(ctx, tx): SessionWriteResult => {
					const entries = appendProjectedPartsInTx(
						ctx,
						tx,
						sessionId,
						turnId,
						`settle:${turnId}:${failure.code}`,
						projects,
						0,
						createdAt,
						minRev,
					);
					let minNext = Math.max(minRev, entries[entries.length - 1]?.rev ?? 0);
					const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minNext);
					minNext = Math.max(minNext, turnRev);
					updateTurn(ctx, tx, turnId, {
						status: "interrupted",
						errorReason,
						finishedAt: createdAt,
						rev: turnRev,
					});
					const updated = findTurnById(tx, turnId);
					const extraTurns: SessionTurnRecord[] = [];
					const queued = listQueuedTurns(tx, sessionId);
					for (const queuedTurn of queued) {
						const queuedNotice = noticePart(
							failure.code,
							"The earlier turn ended interrupted; this message was not sent.",
						);
						const queuedEntries = appendProjectedPartsInTx(
							ctx,
							tx,
							sessionId,
							queuedTurn.id,
							`queued:${turnId}:${queuedTurn.id}`,
							[queuedNotice],
							0,
							createdAt,
							minNext,
						);
						entries.push(...queuedEntries);
						const queuedRev = bumpSessionRev(
							ctx,
							tx,
							sessionId,
							createdAt,
							Math.max(minNext, queuedEntries[queuedEntries.length - 1]?.rev ?? 0),
						);
						minNext = Math.max(minNext, queuedRev);
						updateTurn(ctx, tx, queuedTurn.id, {
							status: "interrupted",
							errorReason,
							finishedAt: createdAt,
							rev: queuedRev,
						});
						const updatedQueued = findTurnById(tx, queuedTurn.id);
						if (updatedQueued !== null) {
							extraTurns.push(updatedQueued);
						}
					}
					return {
						turn: updated,
						turnRev,
						entries,
						sessionRev: minNext,
						extraTurns,
					};
				},
				undefined,
			);
			for (const entry of outcome.entries) {
				publishEntry(sessionId, entry);
			}
			if (outcome.turn !== null) {
				publishTurn(sessionId, outcome.turn);
			}
			for (const extraTurn of outcome.extraTurns ?? []) {
				publishTurn(sessionId, extraTurn);
				runtime.acceptedStatus.delete(extraTurn.id);
			}
			clearTurnRuntime(sessionId, turnId);
			runtime.acceptedStatus.delete(turnId);
			runtime.errorDetail.set(turnId, failure.code);
			if (failure.code !== "aborted") {
				publishError(sessionId, turnId, failure.code);
			}
		}

		if (settle.kind === "confirmed") {
			applyConfirmed();
			return;
		}
		if (settle.kind === "failed") {
			applyFailure(settle.code === "provider_auth_expired" ? "provider_auth_expired" : "provider_failed");
			return;
		}
		if (settle.kind === "aborted") {
			applyFailure("aborted");
			return;
		}
		applyFailure("executor_lost");
	}

	function applyInputNotPlaced(execKey: string): void {
		if (fenced) {
			logLine("late_callback_fenced: service fenced");
			return;
		}
		const entry = unitOfWork(store, (tx) => findEntryByExecKey(tx, execKey));
		if (entry === null) {
			return;
		}
		const sessionId = entry.sessionId;
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		const created = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) =>
				appendSessionEntry(ctx, tx, {
					sessionId,
					turnId: entry.turnId,
					role: "system",
					kind: "notice",
					partial: false,
					payloadJson: JSON.stringify({
						code: "not_placed",
						text: "This steer was not sent.",
					}),
					createdAt,
					minRev: runtime.transientRev,
				}).entry,
			undefined,
		);
		touchRuntimeRev(sessionId, created.rev);
		publishEntry(sessionId, created);
	}

	function createSink(): TurnSink {
		return {
			fragment(turnId, text) {
				recordFragment(turnId, text);
			},
			entry(turnId, entry) {
				recordEntry(turnId, entry);
			},
			tool(turnId, update) {
				recordTool(turnId, update);
			},
			settled(turnId, settle) {
				applySettled(turnId, settle);
			},
			inputNotPlaced(execKey) {
				applyInputNotPlaced(execKey);
			},
		};
	}

	function readHistory(sessionId: string, beforeSeq: number) {
		const entries = unitOfWork(store, (tx) => listAllEntries(tx, sessionId));
		const history = [];
		for (const entry of entries) {
			if (entry.seq >= beforeSeq) {
				continue;
			}
			let payload: unknown = {};
			try {
				payload = JSON.parse(entry.payloadJson) as unknown;
			} catch {
				payload = {};
			}
			history.push({
				seq: entry.seq,
				turnId: entry.turnId,
				role: entry.role,
				kind: entry.kind,
				partial: entry.partial,
				payload,
				createdAt: entry.createdAt,
			});
		}
		return history;
	}

	async function runTurn(args: {
		readonly sessionId: string;
		readonly turnId: string;
		readonly execKey: string;
		readonly content: string;
		readonly mode: MessageMode;
		readonly userSeq: number;
	}): Promise<void> {
		try {
			let session = unitOfWork(store, (tx) => findSessionById(tx, args.sessionId));
			let turn = unitOfWork(store, (tx) => findTurnById(tx, args.turnId));
			if (session === null || session.status !== "open" || turn === null || turn.status !== "running") {
				return;
			}
			let executorRef = session.executorRef;
			if (executorRef === null) {
				const opened = await executor.openConversation({
					sessionId: args.sessionId,
					cwd: session.cwd,
					modelRef: turn.modelRef,
					thinkingLevel: turn.thinkingLevel,
					tools: [],
				});
				executorRef = opened.executorRef;
				authority.run(
					"session.record",
					{ origin: "system", sessionId: args.sessionId },
					(ctx, tx) => {
						updateSession(ctx, tx, args.sessionId, { executorRef });
					},
					undefined,
				);
				session = unitOfWork(store, (tx) => findSessionById(tx, args.sessionId));
				if (session === null) {
					return;
				}
			}
			turn = unitOfWork(store, (tx) => findTurnById(tx, args.turnId));
			if (turn === null || turn.status !== "running") {
				return;
			}
			if (session.status !== "open") {
				return;
			}
			const history = readHistory(args.sessionId, args.userSeq);
			const result = await executor.startTurn(
				{
					executorRef,
					turnId: args.turnId,
					execKey: args.execKey,
					history,
					content: args.content,
					mode: args.mode,
					modelRef: turn.modelRef,
					thinkingLevel: turn.thinkingLevel,
				},
				createSink(),
			);
			if (result === "idle" && args.mode === "steer") {
				const runtime = runtimeFor(args.sessionId);
				const existing = unitOfWork(store, (tx) => findTurnById(tx, args.turnId));
				if (existing !== null && existing.status !== "running") {
					runtime.errorDetail.set(args.turnId, "turn_not_running");
				}
			}
		} catch (error) {
			logLine(`turn_start_failed: ${error instanceof Error ? error.message : String(error)}`);
			const current = unitOfWork(store, (tx) => findTurnById(tx, args.turnId));
			if (current !== null && current.status === "running") {
				applySettled(args.turnId, { kind: "failed", code: "provider_failed" });
			}
		}
	}

	function readRuntimeSnapshot(sessionId: string, activeTurnId: string | null): {
		readonly fragment: SessionSnapshot["fragment"];
		readonly toolStates: readonly ToolState[];
		readonly transientRev: number;
	} {
		const runtime = runtimeFor(sessionId);
		let fragment: SessionSnapshot["fragment"] = null;
		if (runtime.activeTurnId !== null && (runtime.sawFragment || runtime.fragmentRaw !== "")) {
			fragment = {
				turnId: runtime.activeTurnId,
				text: runtime.fragmentPublished || redaction.redactStream(runtime.fragmentRaw).text,
				rev: runtime.fragmentRev,
			};
		}
		const toolStates: ToolState[] = [];
		for (const state of runtime.toolStates.values()) {
			if (activeTurnId === null || state.turnId === activeTurnId) {
				toolStates.push(state);
			}
		}
		let transientRev = runtime.transientRev;
		for (const state of toolStates) {
			transientRev = Math.max(transientRev, state.rev);
		}
		if (fragment !== null) {
			transientRev = Math.max(transientRev, fragment.rev);
		}
		return { fragment, toolStates, transientRev };
	}

	function readSnapshot(sessionId: string): SessionSnapshot | null {
		return unitOfWork(store, (tx) => {
			const session = findSessionById(tx, sessionId);
			if (session === null) {
				return null;
			}
			const headSeq = maxEntrySeq(tx, sessionId);
			const turns = listTurns(tx, sessionId);
			const active = findActiveTurn(tx, sessionId);
			const activeTurnId = active?.id ?? null;
			const runtimeSnapshot = readRuntimeSnapshot(sessionId, activeTurnId);
			const readRev = Math.max(
				session.rev,
				runtimeSnapshot.transientRev,
				runtimeSnapshot.fragment?.rev ?? 0,
			);
			return {
				session,
				dto: toSessionDto(session, headSeq, activeTurnId),
				headSeq,
				turns,
				activeTurnId,
				readRev,
				fragment: runtimeSnapshot.fragment,
				toolStates: runtimeSnapshot.toolStates,
			};
		});
	}

	function createResyncSource(
		snapshot: SessionSnapshot,
		sessionId: string,
	): SseInitialSource {
		let phase = 0;
		let lastSeq = 0;
		let emittedEntries = 0;
		const header = {
			headSeq: snapshot.headSeq,
			rev: snapshot.readRev,
			session: snapshot.dto,
			turns: snapshot.turns.map(toTurnDto),
			toolStates: snapshot.toolStates.map((state) => ({
				turnId: state.turnId,
				callId: state.callId,
				name: state.name,
				status: state.status,
				approvalId: state.approvalId,
				rev: state.rev,
			})),
			fragment: snapshot.fragment,
		};
		return {
			next(): SseFrame | null {
				if (phase === 0) {
					phase = 1;
					const json = redaction.redact(JSON.stringify(header));
					return rawSseFrame(`event: resync\ndata: ${json.slice(0, -1)},"entries":[\n`, "resync", {
						rev: snapshot.readRev,
					});
				}
				if (phase === 1) {
					const entry = unitOfWork(store, (tx) =>
						nextEntryAfter(tx, sessionId, lastSeq, snapshot.headSeq),
					);
					if (entry !== null) {
						lastSeq = entry.seq;
						const entryJson = redaction.redact(JSON.stringify(toEntryDto(entry)));
						const prefix = emittedEntries === 0 ? "" : ",";
						emittedEntries += 1;
						return rawSseFrame(`data: ${prefix}${entryJson}\n`, "resync", {
							rev: snapshot.readRev,
						});
					}
					phase = 2;
				}
				if (phase === 2) {
					phase = 3;
					return rawSseFrame("data: ]}\n\n", "resync", { rev: snapshot.readRev });
				}
				return null;
			},
		};
	}

	function createAfterSource(
		snapshot: SessionSnapshot,
		sessionId: string,
		after: number,
	): SseInitialSource {
		const frames: SseFrame[] = [];
		const entryAfterRev = (() => {
			if (after === 0) {
				return 0;
			}
			return unitOfWork(store, (tx) => findEntryBySeq(tx, sessionId, after)?.rev ?? 0);
		})();
		const qualifyingTurns = snapshot.turns.filter(
			(turn) =>
				(turn.status !== "confirmed" &&
					turn.status !== "interrupted" &&
					turn.status !== "refused") ||
				turn.rev > entryAfterRev,
		);
		for (const turn of qualifyingTurns) {
			frames.push(
				jsonSseFrame(redaction, "turn", toTurnDto(turn), { rev: turn.rev }),
			);
		}
		for (const state of snapshot.toolStates) {
			frames.push(
				jsonSseFrame(
					redaction,
					"tool",
					{
						turnId: state.turnId,
						callId: state.callId,
						name: state.name,
						status: state.status,
						approvalId: state.approvalId,
					},
					{ rev: state.rev },
				),
			);
		}
		if (snapshot.fragment !== null) {
			frames.push(
				jsonSseFrame(
					redaction,
					"fragment",
					{ turnId: snapshot.fragment.turnId, text: snapshot.fragment.text },
					{ rev: snapshot.fragment.rev, fragmentTurnId: snapshot.fragment.turnId },
				),
			);
		}
		let lastSeq = after;
		let phase = 0;
		return {
			next(): SseFrame | null {
				if (phase === 0) {
					const entry = unitOfWork(store, (tx) =>
						nextEntryAfter(tx, sessionId, lastSeq, snapshot.headSeq),
					);
					if (entry !== null) {
						lastSeq = entry.seq;
						return jsonSseFrame(redaction, "entry", toEntryDto(entry), {
							rev: entry.rev,
						});
					}
					phase = 1;
				}
				const frame = frames.shift();
				return frame ?? null;
			},
		};
	}

	function createSession(input: CreateSessionRequest): SessionDto {
		if (input.modelRef !== undefined && !SESSION_MODEL_REF_PATTERN.test(input.modelRef)) {
			throw new AppError("invalid_request", "The request body is invalid.", 400, {
				issues: [{ path: "modelRef", message: "modelRef is malformed." }],
			});
		}
		let projectId: string | null = null;
		let cwd: string;
		if (input.projectId !== undefined) {
			const project = unitOfWork(store, (tx) => projectRepository.findById(tx, input.projectId ?? ""));
			if (project === null) {
				throw new AppError("project_not_found", "The project was not found.", 404);
			}
			if (project.status !== "active") {
				throw new AppError("project_not_active", "The project is not active.", 409);
			}
			projectId = project.id;
			if (input.cwd === undefined) {
				cwd = project.rootPath;
			} else {
				const resolved = normalizeCwd(input.cwd);
				const inside = resolved === project.rootPath || resolved.startsWith(`${project.rootPath}${sep}`);
				if (!inside) {
					throw new AppError(
						"invalid_session_cwd",
						"The session working directory is outside the project.",
						400,
					);
				}
				cwd = resolved;
			}
		} else {
			if (input.cwd === undefined) {
				throw new AppError(
					"invalid_session_cwd",
					"A cwd is required without a project.",
					400,
				);
			}
			cwd = normalizeCwd(input.cwd);
		}
		const createdAt = isoNow(now);
		const record: SessionRecord = {
			id: newPrefixedId("ses"),
			projectId,
			cwd,
			title: input.title === undefined ? "" : redaction.redact(input.title),
			modelRef: input.modelRef ?? DEFAULT_SESSION_MODEL,
			thinkingLevel: input.thinkingLevel ?? DEFAULT_SESSION_THINKING_LEVEL,
			permissionMode: "ask",
			status: "open",
			executorRef: null,
			executorState: "ready",
			forkedFromSessionId: null,
			forkedAtSeq: null,
			rev: 0,
			lastActiveAt: createdAt,
			createdAt,
			closedAt: null,
		};
		const created = authority.run(
			"session.create",
			{ origin: "operator", projectId, sessionId: record.id },
			(ctx, tx) => {
				insertSession(ctx, tx, record);
				return record;
			},
			undefined,
		);
		return toSessionDto(created, 0, null);
	}

	function listSessions(): readonly SessionDto[] {
		return unitOfWork(store, (tx) => {
			const rows = listSessionRecords(tx);
			return rows.map((session) => {
				const headSeq = maxEntrySeq(tx, session.id);
				const active = findActiveTurn(tx, session.id);
				return toSessionDto(session, headSeq, active?.id ?? null);
			});
		});
	}

	function updateSessionService(id: string, input: UpdateSessionRequest): SessionDto {
		const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
		if (existing === null) {
			throw sessionNotFound();
		}
		if (existing.status === "closed") {
			throw new AppError("session_closed", "The session is closed.", 409);
		}
		if (input.permissionMode === "auto") {
			throw new AppError(
				"auto_mode_unavailable",
				"Auto edit mode is not available here.",
				422,
			);
		}
		const fields = Object.entries(input).filter(([, value]) => value !== undefined);
		if (fields.length === 0) {
			throw new AppError("invalid_request", "At least one field is required.", 400);
		}
		const createdAt = isoNow(now);
		const runtime = runtimeFor(id);
		const updated = authority.run(
			"session.update",
			{ origin: "operator", projectId: existing.projectId, sessionId: id },
			(ctx, tx) => {
				if (input.title !== undefined) {
					updateSession(ctx, tx, id, { title: redaction.redact(input.title) });
				}
				if (input.modelRef !== undefined) {
					updateSession(ctx, tx, id, { modelRef: input.modelRef });
				}
				if (input.thinkingLevel !== undefined) {
					updateSession(ctx, tx, id, { thinkingLevel: input.thinkingLevel });
				}
				if (input.permissionMode === "ask") {
					updateSession(ctx, tx, id, { permissionMode: "ask" });
				}
				bumpSessionRev(ctx, tx, id, createdAt, runtime.transientRev);
				return findSessionById(tx, id) as SessionRecord;
			},
			undefined,
		);
		touchRuntimeRev(id, updated.rev);
		const headSeq = unitOfWork(store, (tx) => maxEntrySeq(tx, id));
		const active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
		return toSessionDto(updated, headSeq, active?.id ?? null);
	}

	function buildReceipt(
		entry: SessionEntryRecord,
		turn: SessionTurnRecord,
		acceptedStatus: "running" | "queued" | "refused",
	): MessageReceipt {
		let detail = "no_credential";
		let error: { code: string; detail: string } | null = null;
		if (acceptedStatus === "refused") {
			const notice = unitOfWork(store, (tx) =>
				findLatestEntryForTurn(tx, entry.sessionId, turn.id, "system", "notice"),
			);
			if (notice !== null) {
				try {
					const payload = JSON.parse(notice.payloadJson) as { code?: unknown };
					if (typeof payload.code === "string") {
						detail = payload.code;
					}
				} catch {
					// Keep the fallback detail.
				}
			}
			error = {
				code: turn.errorReason ?? "provider_not_configured",
				detail,
			};
		}
		return {
			requestId: entry.requestId ?? "",
			execKey: entry.execKey ?? "",
			turnId: turn.id,
			seq: entry.seq,
			acceptedStatus,
			currentStatus: turn.status,
			error,
		};
	}

	async function promoteQueued(sessionId: string): Promise<void> {
		await withSessionLock(sessionId, async () => {
			for (;;) {
				if (shutdownRequested()) {
					return;
				}
				const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
				if (session === null || session.status !== "open") {
					return;
				}
				if (session.executorState === "diverged") {
					return;
				}
				const active = unitOfWork(store, (tx) => findActiveTurn(tx, sessionId));
				if (active !== null) {
					return;
				}
				const queued = unitOfWork(store, (tx) => listQueuedTurns(tx, sessionId));
				if (queued.length === 0) {
					return;
				}
				const withSeq = queued.map((turn) => ({
					turn,
					seq:
						unitOfWork(store, (tx) => findFirstUserEntryForTurn(tx, sessionId, turn.id))
							?.seq ?? Number.MAX_SAFE_INTEGER,
				}));
				withSeq.sort((left, right) => {
					if (left.seq !== right.seq) {
						return left.seq - right.seq;
					}
					return left.turn.createdAt < right.turn.createdAt ? -1 : 1;
				});
				const next = withSeq[0]?.turn;
				if (next === undefined) {
					return;
				}
				let preflight: Awaited<ReturnType<ProviderExecutor["preflight"]>>;
				try {
					preflight = await executor.preflight(next.modelRef, next.thinkingLevel);
				} catch {
					preflight = {
						ok: false,
						code: "provider_not_configured",
						detail: "executor_unavailable",
					};
				}
				const recheckedSession = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
				const recheckedTurn = unitOfWork(store, (tx) => findTurnById(tx, next.id));
				if (
					recheckedSession === null ||
					recheckedSession.status !== "open" ||
					recheckedTurn === null ||
					recheckedTurn.status !== "queued"
				) {
					return;
				}
				const runtime = runtimeFor(sessionId);
				const createdAt = isoNow(now);
				if (!preflight.ok) {
					const noticeText = queuedTurnNoticeText(preflight, providerOf(next.modelRef));
					const failed = authority.run(
						"session.record",
						{ origin: "system", sessionId },
						(ctx, tx): { readonly entries: SessionEntryRecord[]; readonly turn: SessionTurnRecord | null } => {
							const entries = appendProjectedPartsInTx(
								ctx,
								tx,
								sessionId,
								next.id,
								`promote-refused:${next.id}`,
								[noticePart(preflight.detail, noticeText)],
								0,
								createdAt,
								runtime.transientRev,
							);
							const rev = bumpSessionRev(
								ctx,
								tx,
								sessionId,
								createdAt,
								Math.max(runtime.transientRev, entries[entries.length - 1]?.rev ?? 0),
							);
							updateTurn(ctx, tx, next.id, {
								status: "refused",
								providerCalls: 0,
								errorReason: preflight.code,
								finishedAt: createdAt,
								rev,
							});
							return { entries, turn: findTurnById(tx, next.id) };
						},
						undefined,
					);
					for (const entry of failed.entries) {
						publishEntry(sessionId, entry);
					}
					runtime.errorDetail.set(next.id, preflight.detail);
					if (failed.turn !== null) {
						publishTurn(sessionId, failed.turn);
					}
					publishError(sessionId, next.id, preflight.code);
					continue;
				}
				const generator = executor.generation();
				const promoted = authority.run(
					"session.record",
					{ origin: "system", sessionId },
					(ctx, tx) => {
						const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, runtime.transientRev);
						updateTurn(ctx, tx, next.id, {
							status: "running",
							providerCalls: 1,
							errorReason: null,
							executorGeneration: generator,
							executorRef: recheckedSession.executorRef,
							startedAt: createdAt,
							finishedAt: null,
							rev: turnRev,
						});
						return findTurnById(tx, next.id);
					},
					undefined,
				);
				if (promoted === null) {
					return;
				}
				touchRuntimeRev(sessionId, promoted.rev);
				publishTurn(sessionId, promoted);
				const userEntry = unitOfWork(store, (tx) =>
					findFirstUserEntryForTurn(tx, sessionId, next.id),
				);
				if (userEntry === null) {
					return;
				}
				void runTurn({
					sessionId,
					turnId: next.id,
					execKey: userEntry.execKey ?? "",
					content: payloadTextOf(userEntry),
					mode: "send",
					userSeq: userEntry.seq,
				});
				return;
			}
		});
	}

	async function sendMessage(
		id: string,
		input: {
			readonly requestId: string;
			readonly content: string;
			readonly mode?: MessageMode;
			readonly turnId?: string;
		},
	): Promise<SendMessageResult> {
		return withSessionLock(id, async () => {
			const mode = input.mode ?? "send";
			let existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) {
				throw sessionNotFound();
			}
			await awaitExecutorReady();
			existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) {
				throw sessionNotFound();
			}
			let redactedContent = redaction.redact(input.content);
			const replayEntry = unitOfWork(store, (tx) => findEntryByRequestId(tx, id, input.requestId));
			if (replayEntry !== null) {
				const storedText = payloadTextOf(replayEntry);
				const replayMode: MessageMode =
					replayEntry.turnId !== null &&
					unitOfWork(store, (tx) =>
						countUserEntriesInTurnBefore(
							tx,
							id,
							replayEntry.turnId ?? "",
							replayEntry.seq,
						),
					) > 0
						? "steer"
						: "send";
				if (storedText !== redactedContent || replayMode !== mode) {
					throw new AppError(
						"request_id_conflict",
						"The requestId was already used with a different message.",
						409,
					);
				}
				const replayTurn =
					replayEntry.turnId === null
						? null
						: unitOfWork(store, (tx) => findTurnById(tx, replayEntry.turnId ?? ""));
				if (replayTurn === null) {
					throw new AppError("invalid_request", "The recorded message has no turn.", 400);
				}
				const runtime = runtimeFor(id);
				const acceptedStatus =
					runtime.acceptedStatus.get(replayTurn.id) ??
					(replayTurn.status === "refused"
						? "refused"
						: replayTurn.status === "queued" || replayTurn.providerCalls === 0
							? "queued"
							: "running");
				const receipt = buildReceipt(replayEntry, replayTurn, acceptedStatus);
				return {
					status: acceptedStatus === "refused" ? 409 : 202,
					receipt,
				};
			}
			if (existing.status === "closed") {
				throw new AppError("session_closed", "The session is closed.", 409);
			}
			if (existing.executorState === "diverged") {
				throw new AppError(
					"executor_diverged",
					"The executor state diverged from the daemon transcript.",
					409,
				);
			}
			if (mode === "steer") {
				const activeTurn = unitOfWork(store, (tx) => findActiveTurn(tx, id));
				if (
					activeTurn === null ||
					activeTurn.status !== "running" ||
					activeTurn.id !== input.turnId
				) {
					throw new AppError(
						"turn_not_running",
						"The steer target turn is not running.",
						409,
					);
				}
				const runtime = runtimeFor(id);
				const execKey = newPrefixedId("exe");
				const createdAt = isoNow(now);
				const maxSeq = unitOfWork(store, (tx) => maxEntrySeq(tx, id));
				pendingSteers.set(execKey, {
					sessionId: id,
					turnId: activeTurn.id,
					content: redactedContent,
					requestId: input.requestId,
				});
				turnSessions.set(activeTurn.id, id);
				let startResult: "accepted" | "idle";
				try {
					startResult = await executor.startTurn(
						{
							executorRef: existing.executorRef ?? "",
							turnId: activeTurn.id,
							execKey,
							history: readHistory(id, maxSeq + 1),
							content: redactedContent,
							mode: "steer",
							modelRef: activeTurn.modelRef,
							thinkingLevel: activeTurn.thinkingLevel,
						},
						createSink(),
					);
				} catch (error) {
					pendingSteers.delete(execKey);
					throw error;
				}
				if (startResult === "idle") {
					pendingSteers.delete(execKey);
					throw new AppError(
						"turn_not_running",
						"The steer target turn is not running.",
						409,
					);
				}
				let entry = unitOfWork(store, (tx) => findEntryByExecKey(tx, execKey));
				let appended = false;
				if (entry === null) {
					entry = authority.run(
						"session.message",
						{ origin: "operator", projectId: existing.projectId, sessionId: id },
						(ctx, tx) =>
							appendSessionEntry(ctx, tx, {
								sessionId: id,
								turnId: activeTurn.id,
								role: "user",
								kind: "message",
								partial: false,
								payloadJson: JSON.stringify({ text: redactedContent }),
								execKey,
								requestId: input.requestId,
								createdAt,
								minRev: runtime.transientRev,
							}).entry,
						undefined,
					);
					appended = true;
					pendingSteers.delete(execKey);
				}
				if (appended) {
					touchRuntimeRev(id, entry.rev);
					publishEntry(id, entry);
				}
				const latestTurn =
					unitOfWork(store, (tx) => findTurnById(tx, activeTurn.id)) ?? activeTurn;
				const receipt = buildReceipt(entry, latestTurn, "running");
				return { status: 202, receipt };
			}
			const activeNow = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			const queuedNow = unitOfWork(store, (tx) => listQueuedTurns(tx, id));
			if (activeNow !== null || queuedNow.length > 0) {
				const runtime = runtimeFor(id);
				const createdAt = isoNow(now);
				const turnId = newPrefixedId("trn");
				const execKey = newPrefixedId("exe");
				const title = existing.title === "" ? titleFromContent(redactedContent) : existing.title;
				const outcome = authority.run(
					"session.message",
					{ origin: "operator", projectId: existing.projectId, sessionId: id },
					(ctx, tx): { entry: SessionEntryRecord; turn: SessionTurnRecord } => {
						insertTurn(ctx, tx, {
							id: turnId,
							sessionId: id,
							status: "queued",
							modelRef: existing.modelRef,
							thinkingLevel: existing.thinkingLevel,
							providerCalls: 0,
							errorReason: null,
							executorGeneration: null,
							executorRef: existing.executorRef,
							usageJson: null,
							rev: 0,
							createdAt,
							startedAt: null,
							finishedAt: null,
						});
						const appended = appendSessionEntry(ctx, tx, {
							sessionId: id,
							turnId,
							role: "user",
							kind: "message",
							partial: false,
							payloadJson: JSON.stringify({ text: redactedContent }),
							execKey,
							requestId: input.requestId,
							createdAt,
							minRev: runtime.transientRev,
						});
						if (title !== existing.title) {
							updateSession(ctx, tx, id, { title });
						}
						const turnRev = bumpSessionRev(
							ctx,
							tx,
							id,
							createdAt,
							Math.max(runtime.transientRev, appended.sessionRev),
						);
						updateTurn(ctx, tx, turnId, { rev: turnRev });
						const turn = findTurnById(tx, turnId);
						if (turn === null) {
							throw new AppError("invalid_request", "The turn could not be recorded.", 400);
						}
						return { entry: appended.entry, turn };
					},
					undefined,
				);
				turnSessions.set(turnId, id);
				runtime.acceptedStatus.set(turnId, "queued");
				touchRuntimeRev(id, outcome.turn.rev);
				publishEntry(id, outcome.entry);
				publishTurn(id, outcome.turn);
				return {
					status: 202,
					receipt: buildReceipt(outcome.entry, outcome.turn, "queued"),
				};
			}
			let preflight: Awaited<ReturnType<ProviderExecutor["preflight"]>>;
			try {
				preflight = await executor.preflight(existing.modelRef, existing.thinkingLevel);
			} catch {
				preflight = {
					ok: false,
					code: "provider_not_configured",
					detail: "executor_unavailable",
				};
			}
			redactedContent = redaction.redact(input.content);
			if (!preflight.ok) {
				return commitRefused(id, input.requestId, redactedContent, preflight);
			}
			const rechecked = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (rechecked === null) {
				throw sessionNotFound();
			}
			if (rechecked.status === "closed") {
				throw new AppError("session_closed", "The session is closed.", 409);
			}
			const runtime = runtimeFor(id);
			const createdAt = isoNow(now);
			const turnId = newPrefixedId("trn");
			const execKey = newPrefixedId("exe");
			const generator = executor.generation();
			const title = rechecked.title === "" ? titleFromContent(redactedContent) : rechecked.title;
			const outcome = authority.run(
				"session.message",
				{ origin: "operator", projectId: rechecked.projectId, sessionId: id },
				(ctx, tx): { entry: SessionEntryRecord; turn: SessionTurnRecord; turnRev: number } => {
					insertTurn(ctx, tx, {
						id: turnId,
						sessionId: id,
						status: "running",
						modelRef: rechecked.modelRef,
						thinkingLevel: rechecked.thinkingLevel,
						providerCalls: 1,
						errorReason: null,
						executorGeneration: generator,
						executorRef: rechecked.executorRef,
						usageJson: null,
						rev: 0,
						createdAt,
						startedAt: createdAt,
						finishedAt: null,
					});
					const appended = appendSessionEntry(ctx, tx, {
						sessionId: id,
						turnId,
						role: "user",
						kind: "message",
						partial: false,
						payloadJson: JSON.stringify({ text: redactedContent }),
						execKey,
						requestId: input.requestId,
						createdAt,
						minRev: runtime.transientRev,
					});
					if (title !== rechecked.title) {
						updateSession(ctx, tx, id, { title });
					}
					const turnRev = bumpSessionRev(
						ctx,
						tx,
						id,
						createdAt,
						Math.max(runtime.transientRev, appended.sessionRev),
					);
					updateTurn(ctx, tx, turnId, { rev: turnRev });
					const turn = findTurnById(tx, turnId);
					if (turn === null) {
						throw new AppError("invalid_request", "The turn could not be recorded.", 400);
					}
					return { entry: appended.entry, turn, turnRev };
				},
				undefined,
			);
			turnSessions.set(turnId, id);
			runtime.acceptedStatus.set(turnId, "running");
			touchRuntimeRev(id, outcome.turnRev);
			publishEntry(id, outcome.entry);
			publishTurn(id, outcome.turn);
			const receipt = buildReceipt(outcome.entry, outcome.turn, "running");
			void runTurn({
				sessionId: id,
				turnId,
				execKey,
				content: redactedContent,
				mode: "send",
				userSeq: outcome.entry.seq,
			});
			return { status: 202, receipt };
		});
	}


	function commitRefused(
		sessionId: string,
		requestId: string,
		redactedContent: string,
		failure: {
			readonly code: "provider_not_configured" | "provider_auth_expired";
			readonly detail: string;
		},
	): SendMessageResult {
		const existing = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (existing === null) {
			throw sessionNotFound();
		}
		if (existing.status === "closed") {
			throw new AppError("session_closed", "The session is closed.", 409);
		}
		const runtime = runtimeFor(sessionId);
		const createdAt = isoNow(now);
		const turnId = newPrefixedId("trn");
		const execKey = newPrefixedId("exe");
		const title = existing.title === "" ? titleFromContent(redactedContent) : existing.title;
		const noticeText =
			failure.code === "provider_auth_expired"
				? `Your Pi login for ${providerOf(existing.modelRef)} has expired. Run \`pi\` and sign in again, then resend.`
				: `Nothing was sent: ${failure.detail}.`;
		const outcome = authority.run(
			"session.message",
			{ origin: "operator", projectId: existing.projectId, sessionId },
			(ctx, tx): { entry: SessionEntryRecord; notice: SessionEntryRecord; turn: SessionTurnRecord; turnRev: number } => {
				insertTurn(ctx, tx, {
					id: turnId,
					sessionId,
					status: "refused",
					modelRef: existing.modelRef,
					thinkingLevel: existing.thinkingLevel,
					providerCalls: 0,
					errorReason: failure.code,
					executorGeneration: null,
					executorRef: existing.executorRef,
					usageJson: null,
					rev: 0,
					createdAt,
					startedAt: null,
					finishedAt: createdAt,
				});
				const entry = appendSessionEntry(ctx, tx, {
					sessionId,
					turnId,
					role: "user",
					kind: "message",
					partial: false,
					payloadJson: JSON.stringify({ text: redactedContent }),
					execKey,
					requestId,
					createdAt,
					minRev: runtime.transientRev,
				});
				const notice = appendSessionEntry(ctx, tx, {
					sessionId,
					turnId,
					role: "system",
					kind: "notice",
					partial: false,
					payloadJson: JSON.stringify({
						code: redaction.redact(failure.detail),
						text: redaction.redact(noticeText),
					}),
					createdAt,
					minRev: Math.max(runtime.transientRev, entry.sessionRev),
				});
				if (title !== existing.title) {
					updateSession(ctx, tx, sessionId, { title });
				}
				const turnRev = bumpSessionRev(
					ctx,
					tx,
					sessionId,
					createdAt,
					Math.max(runtime.transientRev, notice.sessionRev),
				);
				updateTurn(ctx, tx, turnId, { rev: turnRev });
				const turn = findTurnById(tx, turnId);
				if (turn === null) {
					throw new AppError("invalid_request", "The turn could not be recorded.", 400);
				}
				return { entry: entry.entry, notice: notice.entry, turn, turnRev };
			},
			undefined,
		);
		turnSessions.set(turnId, sessionId);
		runtime.acceptedStatus.set(turnId, "refused");
		runtime.errorDetail.set(turnId, failure.detail);
		touchRuntimeRev(sessionId, outcome.turnRev);
		publishEntry(sessionId, outcome.entry);
		publishEntry(sessionId, outcome.notice);
		publishTurn(sessionId, outcome.turn);
		publishError(sessionId, turnId, failure.code);
		return {
			status: 409,
			receipt: buildReceipt(outcome.entry, outcome.turn, "refused"),
		};
	}

	function openSessionEvents(
		sessionId: string,
		url: URL,
		requestSignal?: AbortSignal,
	): Response {
		for (const key of url.searchParams.keys()) {
			if (key !== "after") {
				throw new AppError("invalid_query", "Only the after query parameter is allowed.", 400);
			}
		}
		const exists = unitOfWork(store, (tx) => findSessionById(tx, sessionId) !== null);
		if (!exists) {
			throw sessionNotFound();
		}
		const channel = hub.acquire(sessionKey(sessionId));
		let attached = false;
		let readRev = 0;
		const early: SsePublishedEvent[] = [];
		const unsubscribe = hub.subscribe(sessionKey(sessionId), (event) => {
			if (!attached) {
				early.push(event);
				return;
			}
			if (event.rev === undefined || event.rev > readRev) {
				channel.enqueuePublished(event);
			}
		});
		channel.setUnsubscribe(unsubscribe);
		try {
			const snapshot = readSnapshot(sessionId);
			if (snapshot === null) {
				throw sessionNotFound();
			}
			readRev = snapshot.readRev;
			channel.setLastRev(readRev);
			const values = url.searchParams.has("after") ? url.searchParams.getAll("after") : null;
			const cursor = parseCursor(values, snapshot.headSeq);
			channel.setInitialSource(
				cursor.kind === "resync"
					? createResyncSource(snapshot, sessionId)
					: createAfterSource(snapshot, sessionId, cursor.after),
			);
			attached = true;
			for (const event of early) {
				if (event.rev === undefined || event.rev > readRev) {
					channel.enqueuePublished(event);
				}
			}
			return channel.createResponse(requestSignal);
		} catch (error) {
			attached = true;
			channel.cancel();
			throw error;
		}
	}

	async function abortSession(id: string): Promise<{ readonly aborted: true }> {
		return withSessionLock(id, async () => {
			const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) {
				throw sessionNotFound();
			}
			let active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			if (active?.status === "recovering") {
				await awaitExecutorReady();
				active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			}
			const initialQueued = unitOfWork(store, (tx) => listQueuedTurns(tx, id));
			if (
				active === null &&
				initialQueued.length === 0
			) {
				return { aborted: true } as const;
			}
			const runtime = runtimeFor(id);
			const createdAt = isoNow(now);
			const outcome = authority.run(
				"session.abort",
				{ origin: "operator", projectId: existing.projectId, sessionId: id },
				(ctx, tx): SessionWriteResult => {
					const entries: SessionEntryRecord[] = [];
					const turns: SessionTurnRecord[] = [];
					let minRev = runtime.transientRev;
					const currentActive = findActiveTurn(tx, id);
					if (
						currentActive !== null &&
						(currentActive.status === "running" || currentActive.status === "recovering")
					) {
						const partial = partialEntryProject(id, currentActive.id);
						if (partial !== null) {
							const partialEntries = appendProjectedPartsInTx(
								ctx,
								tx,
								id,
								currentActive.id,
								`abort:${currentActive.id}`,
								[partial],
								0,
								createdAt,
								minRev,
							);
							entries.push(...partialEntries);
							minRev = Math.max(
								minRev,
								partialEntries[partialEntries.length - 1]?.rev ?? minRev,
							);
						}
						const noticeEntries = appendProjectedPartsInTx(
							ctx,
							tx,
							id,
							currentActive.id,
							`abort-notice:${currentActive.id}`,
							[noticePart("aborted", "The turn was aborted; nothing was resent.")],
							0,
							createdAt,
							minRev,
						);
						entries.push(...noticeEntries);
						minRev = Math.max(
							minRev,
							noticeEntries[noticeEntries.length - 1]?.rev ?? minRev,
						);
						const turnRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
						minRev = Math.max(minRev, turnRev);
						updateTurn(ctx, tx, currentActive.id, {
							status: "interrupted",
							errorReason: "aborted",
							finishedAt: createdAt,
							rev: turnRev,
						});
						const updated = findTurnById(tx, currentActive.id);
						if (updated !== null) {
							turns.push(updated);
						}
					}
					const queued = listQueuedTurns(tx, id);
					for (const queuedTurn of queued) {
						const queuedNotice = appendProjectedPartsInTx(
							ctx,
							tx,
							id,
							queuedTurn.id,
							`abort-queued:${queuedTurn.id}`,
							[
								noticePart(
									"aborted",
									"This message was not sent because the session was aborted.",
								),
							],
							0,
							createdAt,
							minRev,
						);
						entries.push(...queuedNotice);
						minRev = Math.max(
							minRev,
							queuedNotice[queuedNotice.length - 1]?.rev ?? minRev,
						);
						const queuedRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
						minRev = Math.max(minRev, queuedRev);
						updateTurn(ctx, tx, queuedTurn.id, {
							status: "interrupted",
							errorReason: "aborted",
							finishedAt: createdAt,
							rev: queuedRev,
						});
						const updatedQueued = findTurnById(tx, queuedTurn.id);
						if (updatedQueued !== null) {
							turns.push(updatedQueued);
						}
					}
					return {
						turn: null,
						turnRev: minRev,
						entries,
						sessionRev: minRev,
						extraTurns: turns,
					};
				},
				undefined,
			);
			const events: Array<{ readonly rev: number; readonly apply: () => void }> = [];
			for (const entry of outcome.entries) {
				events.push({
					rev: entry.rev,
					apply: () => publishEntry(id, entry),
				});
			}
			for (const turn of outcome.extraTurns ?? []) {
				events.push({
					rev: turn.rev,
					apply: () => publishTurn(id, turn),
				});
				runtime.acceptedStatus.delete(turn.id);
			}
			events.sort((left, right) => left.rev - right.rev);
			for (const event of events) {
				event.apply();
			}
			for (const turn of outcome.extraTurns ?? []) {
				if (turn.status === "interrupted") {
					clearTurnRuntime(id, turn.id);
				}
			}
			if (existing.executorRef !== null) {
				void executor.abort(existing.executorRef).catch((error: unknown) => {
					logLine(
						`executor_abort_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
			return { aborted: true } as const;
		});
	}

	function projectRecoveredEntry(
		sessionId: string,
		turnId: string,
		entry: ExecutorEntryInput,
	): readonly SessionEntryRecord[] {
		const projects = projectEntry(entry);
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		const appended = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				if (entry.execKey !== undefined) {
					const existing = findEntryByExecKey(tx, entry.execKey);
					if (existing !== null) {
						linkUserEntryExecutorRef(
							ctx,
							tx,
							sessionId,
							entry.execKey,
							`${entry.executorEntryId}:0`,
						);
						return appendProjectedPartsInTx(
							ctx,
							tx,
							sessionId,
							turnId,
							entry.executorEntryId,
							projects,
							1,
							createdAt,
							runtime.transientRev,
						);
					}
					const userPart = projects[0];
					const inserted = appendSessionEntry(ctx, tx, {
						sessionId,
						turnId: entry.turnId ?? turnId,
						role: userPart?.role ?? "user",
						kind: userPart?.kind ?? "message",
						partial: userPart?.partial ?? false,
						payloadJson: userPart?.payloadJson ?? JSON.stringify({ text: "" }),
						execKey: entry.execKey,
						requestId: entry.requestId ?? null,
						executorRef: `${entry.executorEntryId}:0`,
						createdAt,
						minRev: runtime.transientRev,
					});
					const rest = appendProjectedPartsInTx(
						ctx,
						tx,
						sessionId,
						turnId,
						entry.executorEntryId,
						projects,
						1,
						createdAt,
						Math.max(runtime.transientRev, inserted.sessionRev),
					);
					return [inserted.entry, ...rest];
				}
				return appendProjectedPartsInTx(
					ctx,
					tx,
					sessionId,
					turnId,
					entry.executorEntryId,
					projects,
					0,
					createdAt,
					runtime.transientRev,
				);
			},
			undefined,
		);
		for (const row of appended) {
			touchRuntimeRev(sessionId, row.rev);
			publishEntry(sessionId, row);
		}
		return appended;
	}

	function markRecoveringInterrupted(
		sessionId: string,
		turns: readonly SessionTurnRecord[],
		noticeText: string,
	): void {
		if (turns.length === 0) {
			return;
		}
		const createdAt = isoNow(now);
		const events: Array<{ readonly rev: number; readonly apply: () => void }> = [];
		for (const turn of turns) {
			const outcome = authority.run(
				"session.recover",
				{ origin: "system", sessionId },
				(ctx, tx): { entries: SessionEntryRecord[]; turn: SessionTurnRecord | null } => {
					const entries = appendProjectedPartsInTx(
						ctx,
						tx,
						sessionId,
						turn.id,
						`recover:${turn.id}`,
						[noticePart("daemon_restart", noticeText)],
						0,
						createdAt,
						runtimeFor(sessionId).transientRev,
					);
					const rev = bumpSessionRev(
						ctx,
						tx,
						sessionId,
						createdAt,
						Math.max(
							runtimeFor(sessionId).transientRev,
							entries[entries.length - 1]?.rev ?? 0,
						),
					);
					updateTurn(ctx, tx, turn.id, {
						status: "interrupted",
						errorReason: "daemon_restart",
						finishedAt: createdAt,
						rev,
					});
					return { entries, turn: findTurnById(tx, turn.id) };
				},
				undefined,
			);
			for (const entry of outcome.entries) {
				events.push({ rev: entry.rev, apply: () => publishEntry(sessionId, entry) });
			}
			if (outcome.turn !== null) {
				const updated = outcome.turn;
				events.push({ rev: updated.rev, apply: () => publishTurn(sessionId, updated) });
				runtimeFor(sessionId).acceptedStatus.delete(updated.id);
			}
		}
		events.sort((left, right) => left.rev - right.rev);
		for (const event of events) {
			event.apply();
		}
	}

	async function reconcileRecovering(executorToUse: ProviderExecutor): Promise<void> {
		const recovering = unitOfWork(store, (tx) => listTurnsByStatus(tx, ["recovering"]));
		const bySession = new Map<string, SessionTurnRecord[]>();
		for (const turn of recovering) {
			const list = bySession.get(turn.sessionId) ?? [];
			list.push(turn);
			bySession.set(turn.sessionId, list);
		}
		const standardNotice =
			"The daemon stopped while this turn was running; nothing was resent.";
		for (const [sessionId, turns] of bySession) {
			const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
			if (session === null) {
				continue;
			}
			if (session.executorRef === null) {
				markRecoveringInterrupted(sessionId, turns, standardNotice);
				continue;
			}
			let entries: readonly ExecutorEntryInput[] = [];
			let diverged = false;
			try {
				entries = await executorToUse.reconcile(session.executorRef, null);
			} catch {
				diverged = true;
			}
			if (!diverged) {
				const refs = new Set<string>();
				for (const entry of entries) {
					for (let index = 0; index < entry.parts.length; index += 1) {
						refs.add(`${entry.executorEntryId}:${index}`);
					}
				}
				const auroraEntries = unitOfWork(store, (tx) => listAllEntries(tx, sessionId));
				for (const auroraEntry of auroraEntries) {
					if (
						auroraEntry.executorRef !== null &&
						/^\d+:\d+$/.test(auroraEntry.executorRef) &&
						!refs.has(auroraEntry.executorRef)
					) {
						diverged = true;
						break;
					}
				}
			}
			if (diverged) {
				authority.run(
					"session.recover",
					{ origin: "system", sessionId },
					(ctx, tx) => {
						updateSession(ctx, tx, sessionId, { executorState: "diverged" });
					},
					undefined,
				);
				markRecoveringInterrupted(sessionId, turns, standardNotice);
				continue;
			}
			const sortedEntries = entries.toSorted(
				(left, right) => Number(left.executorEntryId) - Number(right.executorEntryId),
			);
			for (const turn of turns) {
				const userEntry = unitOfWork(store, (tx) =>
					findFirstUserEntryForTurn(tx, sessionId, turn.id),
				);
				if (userEntry === null) {
					markRecoveringInterrupted(sessionId, [turn], standardNotice);
					continue;
				}
				const userPiEntry = sortedEntries.find(
					(entry) =>
						entry.execKey !== undefined &&
						userEntry.execKey !== null &&
						entry.execKey === userEntry.execKey,
				);
				if (userPiEntry === undefined) {
					markRecoveringInterrupted(sessionId, [turn], standardNotice);
					continue;
				}
				projectRecoveredEntry(sessionId, turn.id, userPiEntry);
				const userPiId = Number(userPiEntry.executorEntryId);
				const afterEntries = sortedEntries.filter(
					(entry) => Number(entry.executorEntryId) > userPiId,
				);
				for (const entry of afterEntries) {
					projectRecoveredEntry(sessionId, turn.id, entry);
				}
				let finalEntry: ExecutorEntryInput | null = null;
				for (const entry of afterEntries) {
					const hasInterrupt = entry.parts.some((part) => part.kind === "interrupt");
					const hasToolCall = entry.parts.some(
						(part) => part.role === "assistant" && part.kind === "tool_call",
					);
					const hasMessage = entry.parts.some(
						(part) => part.role === "assistant" && part.kind === "message",
					);
					if (hasInterrupt) {
						finalEntry = null;
					} else if (hasToolCall) {
						finalEntry = null;
					} else if (hasMessage) {
						finalEntry = entry;
					}
				}
				let finalRowExists = false;
				if (finalEntry !== null) {
					const messageIndex = finalEntry.parts.findIndex(
						(part) => part.role === "assistant" && part.kind === "message",
					);
					if (messageIndex >= 0) {
						finalRowExists =
							unitOfWork(store, (tx) =>
								findEntryByExecutorRef(
									tx,
									sessionId,
									`${finalEntry.executorEntryId}:${messageIndex}`,
								),
							) !== null;
					}
				}
				if (finalEntry !== null && finalRowExists) {
					const createdAt = isoNow(now);
					const updated = authority.run(
						"session.recover",
						{ origin: "system", sessionId },
						(ctx, tx) => {
							const rev = bumpSessionRev(
								ctx,
								tx,
								sessionId,
								createdAt,
								runtimeFor(sessionId).transientRev,
							);
							updateTurn(ctx, tx, turn.id, {
								status: "confirmed",
								errorReason: null,
								finishedAt: createdAt,
								rev,
							});
							return findTurnById(tx, turn.id);
						},
						undefined,
					);
					if (updated !== null) {
						publishTurn(sessionId, updated);
					}
					continue;
				}
				markRecoveringInterrupted(sessionId, [turn], standardNotice);
			}
		}
		await recoverForkingSessions(executorToUse);
	}

	function handleExecutorUnavailable(): void {
		const recovering = unitOfWork(store, (tx) => listTurnsByStatus(tx, ["recovering"]));
		const bySession = new Map<string, SessionTurnRecord[]>();
		for (const turn of recovering) {
			const list = bySession.get(turn.sessionId) ?? [];
			list.push(turn);
			bySession.set(turn.sessionId, list);
		}
		for (const [sessionId, turns] of bySession) {
			markRecoveringInterrupted(
				sessionId,
				turns,
				"The daemon stopped while this turn was running; it could not be verified, and nothing was resent.",
			);
		}
	}

	function fence(): void {
		fenced = true;
	}

	function closeStreams(): void {
		hub.closeAll();
	}


	async function closeSession(id: string): Promise<SessionDto> {
		return withSessionLock(id, async () => {
			const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) {
				throw sessionNotFound();
			}
			if (existing.status === "closed") {
				const headSeq = unitOfWork(store, (tx) => maxEntrySeq(tx, id));
				return toSessionDto(existing, headSeq, null);
			}
			let active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			if (active?.status === "recovering") {
				await awaitExecutorReady();
				const refreshed = unitOfWork(store, (tx) => findSessionById(tx, id));
				if (refreshed === null) {
					throw sessionNotFound();
				}
				if (refreshed.status === "closed") {
					const headSeq = unitOfWork(store, (tx) => maxEntrySeq(tx, id));
					return toSessionDto(refreshed, headSeq, null);
				}
				active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			}
			const runtime = runtimeFor(id);
			const createdAt = isoNow(now);
			const hadActive = active !== null;
			const outcome = authority.run(
				"session.close",
				{ origin: "operator", projectId: existing.projectId, sessionId: id },
				(ctx, tx): SessionWriteResult => {
					const entries: SessionEntryRecord[] = [];
					const turns: SessionTurnRecord[] = [];
					let minRev = runtime.transientRev;
					const currentActive = findActiveTurn(tx, id);
					if (
						currentActive !== null &&
						(currentActive.status === "running" || currentActive.status === "recovering")
					) {
						const partial = partialEntryProject(id, currentActive.id);
						if (partial !== null) {
							const partialEntries = appendProjectedPartsInTx(
								ctx,
								tx,
								id,
								currentActive.id,
								`close:${currentActive.id}`,
								[partial],
								0,
								createdAt,
								minRev,
							);
							entries.push(...partialEntries);
							minRev = Math.max(
								minRev,
								partialEntries[partialEntries.length - 1]?.rev ?? minRev,
							);
						}
						const noticeEntries = appendProjectedPartsInTx(
							ctx,
							tx,
							id,
							currentActive.id,
							`close-notice:${currentActive.id}`,
							[
								noticePart(
									"session_closed",
									"The session was closed while this turn was running; nothing was resent.",
								),
							],
							0,
							createdAt,
							minRev,
						);
						entries.push(...noticeEntries);
						minRev = Math.max(
							minRev,
							noticeEntries[noticeEntries.length - 1]?.rev ?? minRev,
						);
						const turnRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
						minRev = Math.max(minRev, turnRev);
						updateTurn(ctx, tx, currentActive.id, {
							status: "interrupted",
							errorReason: "session_closed",
							finishedAt: createdAt,
							rev: turnRev,
						});
						const updated = findTurnById(tx, currentActive.id);
						if (updated !== null) {
							turns.push(updated);
						}
					}
					const queued = listQueuedTurns(tx, id);
					for (const queuedTurn of queued) {
						const queuedNotice = appendProjectedPartsInTx(
							ctx,
							tx,
							id,
							queuedTurn.id,
							`close-queued:${queuedTurn.id}`,
							[
								noticePart(
									"session_closed",
									"This message was not sent because the session was closed.",
								),
							],
							0,
							createdAt,
							minRev,
						);
						entries.push(...queuedNotice);
						minRev = Math.max(
							minRev,
							queuedNotice[queuedNotice.length - 1]?.rev ?? minRev,
						);
						const queuedRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
						minRev = Math.max(minRev, queuedRev);
						updateTurn(ctx, tx, queuedTurn.id, {
							status: "interrupted",
							errorReason: "session_closed",
							finishedAt: createdAt,
							rev: queuedRev,
						});
						const updatedQueued = findTurnById(tx, queuedTurn.id);
						if (updatedQueued !== null) {
							turns.push(updatedQueued);
						}
					}
					authority.endSessionIn(tx, id);
					const finalRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
					minRev = Math.max(minRev, finalRev);
					updateSession(ctx, tx, id, {
						status: "closed",
						closedAt: createdAt,
					});
					return {
						turn: null,
						turnRev: minRev,
						entries,
						sessionRev: minRev,
						extraTurns: turns,
					};
				},
				undefined,
			);
			const events: Array<{ readonly rev: number; readonly apply: () => void }> = [];
			for (const entry of outcome.entries) {
				events.push({ rev: entry.rev, apply: () => publishEntry(id, entry) });
			}
			for (const turn of outcome.extraTurns ?? []) {
				events.push({ rev: turn.rev, apply: () => publishTurn(id, turn) });
				runtime.acceptedStatus.delete(turn.id);
				clearTurnRuntime(id, turn.id);
			}
			events.sort((left, right) => left.rev - right.rev);
			for (const event of events) {
				event.apply();
			}
			if (hadActive && existing.executorRef !== null) {
				void executor.abort(existing.executorRef).catch((error: unknown) => {
					logLine(
						`executor_abort_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
			const closed = unitOfWork(store, (tx) => findSessionById(tx, id));
			const headSeq = unitOfWork(store, (tx) => maxEntrySeq(tx, id));
			return toSessionDto(closed ?? existing, headSeq, null);
		});
	}

	async function forkSession(id: string, input?: ForkRequest): Promise<SessionDto> {
		await awaitExecutorReady();
		return withSessionLock(id, async () => {
			const parent = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (parent === null) {
				throw sessionNotFound();
			}
			const snapshot = unitOfWork(store, (tx) => {
				const entries = listAllEntries(tx, id);
				const turns = listTurns(tx, id);
				const headSeq = maxEntrySeq(tx, id);
				return { entries, turns, headSeq };
			});
			const headSeq = snapshot.headSeq;
			const requested = input?.atSeq;
			if (requested !== undefined && requested > headSeq) {
				throw new AppError(
					"fork_seq_out_of_range",
					"The fork cut is beyond the session head.",
					422,
				);
			}
			let atSeq: number;
			if (requested === undefined) {
				atSeq = headSeq;
				while (atSeq > 0 && !isSafeForkCut(atSeq, snapshot.entries, snapshot.turns)) {
					atSeq -= 1;
				}
			} else {
				if (!isSafeForkCut(requested, snapshot.entries, snapshot.turns)) {
					let nearest = requested;
					while (nearest > 0 && !isSafeForkCut(nearest, snapshot.entries, snapshot.turns)) {
						nearest -= 1;
					}
					throw new AppError(
						"fork_cut_unsafe",
						"The fork cut is not at a safe turn boundary.",
						422,
						{ nearestSafeSeq: nearest },
					);
				}
				atSeq = requested;
			}
			if (atSeq === 0 && snapshot.entries.length > 0 && !isSafeForkCut(0, snapshot.entries, snapshot.turns)) {
				// Cut 0 is always safe by definition.
			}
			const createdAt = isoNow(now);
			const childId = newPrefixedId("ses");
			const parentEntries = snapshot.entries.filter((entry) => entry.seq <= atSeq);
			const copiedTurnIds = [
				...new Set(
					parentEntries
						.map((entry) => entry.turnId)
						.filter((turnId): turnId is string => turnId !== null),
				),
			];
			const child = authority.run(
				"session.fork",
				{ origin: "operator", projectId: parent.projectId, sessionId: childId },
				(ctx, tx): SessionRecord => {
					const record: SessionRecord = {
						id: childId,
						projectId: parent.projectId,
						cwd: parent.cwd,
						title: `${parent.title} (fork)`,
						modelRef: parent.modelRef,
						thinkingLevel: parent.thinkingLevel,
						permissionMode: "ask",
						status: "open",
						executorRef: null,
						executorState: "forking",
						forkedFromSessionId: parent.id,
						forkedAtSeq: atSeq,
						rev: 0,
						lastActiveAt: createdAt,
						createdAt,
						closedAt: null,
					};
					insertSession(ctx, tx, record);
					const turnMap = new Map<string, SessionTurnRecord>();
					for (const parentTurnId of copiedTurnIds) {
						const parentTurn = snapshot.turns.find((candidate) => candidate.id === parentTurnId);
						if (parentTurn === undefined) {
							continue;
						}
						const childTurnId = newPrefixedId("trn");
						const copiedTurn: SessionTurnRecord = {
							...parentTurn,
							id: childTurnId,
							sessionId: childId,
							rev: 0,
						};
						insertTurn(ctx, tx, copiedTurn);
						turnMap.set(parentTurnId, copiedTurn);
					}
					let minRev = 0;
					for (const parentEntry of parentEntries) {
						const turnId =
							parentEntry.turnId === null
								? null
								: (turnMap.get(parentEntry.turnId)?.id ?? null);
						const rev = bumpSessionRev(ctx, tx, childId, createdAt, minRev);
						minRev = Math.max(minRev, rev);
						insertEntryAtSeq(ctx, tx, {
							...parentEntry,
							sessionId: childId,
							turnId,
							rev,
							execKey: null,
							requestId: null,
						});
					}
					for (const copiedTurn of turnMap.values()) {
						const rev = bumpSessionRev(ctx, tx, childId, createdAt, minRev);
						minRev = Math.max(minRev, rev);
						updateTurn(ctx, tx, copiedTurn.id, { rev });
					}
					updateSession(ctx, tx, childId, {});
					const updated = findSessionById(tx, childId);
					return updated ?? record;
				},
				undefined,
			);
			const lastEntryWithRef = parentEntries
				.toReversed()
				.find((entry) => entry.executorRef !== null && /^\d+:\d+$/.test(entry.executorRef));
			let executorRef: string | null = null;
			try {
				if (lastEntryWithRef?.executorRef !== undefined && lastEntryWithRef.executorRef !== null && parent.executorRef !== null) {
					const forked = await executor.fork({
						executorRef: parent.executorRef,
						atExecutorEntryRef: lastEntryWithRef.executorRef,
					});
					executorRef = forked.executorRef;
				} else {
					const opened = await executor.openConversation({
						sessionId: childId,
						cwd: child.cwd,
						modelRef: child.modelRef,
						thinkingLevel: child.thinkingLevel,
						tools: [],
					});
					executorRef = opened.executorRef;
				}
			} catch (error) {
				logLine(
					`fork_executor_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			const finalChild = authority.run(
				"session.record",
				{ origin: "system", sessionId: childId },
				(ctx, tx) => {
					updateSession(ctx, tx, childId, {
						executorRef,
						executorState: executorRef === null ? "diverged" : "ready",
					});
					const updated = findSessionById(tx, childId);
					if (updated === null) {
						return child;
					}
					return updated;
				},
				undefined,
			);
			const head = unitOfWork(store, (tx) => maxEntrySeq(tx, childId));
			return toSessionDto(finalChild, head, null);
		});
	}

	async function recoverForkingSessions(executorToUse: ProviderExecutor): Promise<void> {
		const sessions = unitOfWork(store, (tx) => listSessionRecords(tx));
		for (const child of sessions) {
			if (child.executorState !== "forking") {
				continue;
			}
			const parent =
				child.forkedFromSessionId === null
					? null
					: unitOfWork(store, (tx) => findSessionById(tx, child.forkedFromSessionId ?? ""));
			const childEntries = unitOfWork(store, (tx) => listAllEntries(tx, child.id));
			const lastEntryWithRef = childEntries
				.toReversed()
				.find((entry) => entry.executorRef !== null && /^\d+:\d+$/.test(entry.executorRef));
			let executorRef: string | null = null;
			try {
				if (
					lastEntryWithRef?.executorRef !== undefined &&
					lastEntryWithRef.executorRef !== null &&
					parent !== null &&
					parent.executorRef !== null
				) {
					const forked = await executorToUse.fork({
						executorRef: parent.executorRef,
						atExecutorEntryRef: lastEntryWithRef.executorRef,
					});
					executorRef = forked.executorRef;
				} else {
					const opened = await executorToUse.openConversation({
						sessionId: child.id,
						cwd: child.cwd,
						modelRef: child.modelRef,
						thinkingLevel: child.thinkingLevel,
						tools: [],
					});
					executorRef = opened.executorRef;
				}
			} catch (error) {
				logLine(
					`fork_recovery_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			authority.run(
				"session.recover",
				{ origin: "system", sessionId: child.id },
				(ctx, tx) => {
					updateSession(ctx, tx, child.id, {
						executorRef,
						executorState: executorRef === null ? "diverged" : "ready",
					});
				},
				undefined,
			);
		}
	}

	async function closeExecutor(deadlineMs: number): Promise<void> {
		await executor.close(deadlineMs);
	}

	return {
		createSession,
		listSessions,
		updateSession: updateSessionService,
		sendMessage,
		openSessionEvents,
		abortSession,
		closeSession,
		forkSession,
		reconcileRecovering,
		handleExecutorUnavailable,
		fence,
		closeStreams,
		countActiveSessions() {
			return unitOfWork(store, (tx) => countActiveSessionRows(tx));
		},
		hub,
		closeExecutor,
	};
}

export function listSessionsRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/sessions",
		handler: () => jsonResponse(200, { sessions: service.listSessions() }),
	};
}

export function createSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions",
		bodySchema: {
			safeParse(input: unknown) {
				return createSessionSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: ({ body }) => {
			const input = body as CreateSessionRequest;
			return jsonResponse(201, { session: service.createSession(input) });
		},
	};
}

export function updateSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "PATCH",
		path: "/api/sessions/:id",
		bodySchema: {
			safeParse(input: unknown) {
				return updateSessionSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: ({ params, body }) => {
			const input = body as UpdateSessionRequest;
			return jsonResponse(200, { session: service.updateSession(params.id ?? "", input) });
		},
	};
}

export function sendMessageRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/messages",
		bodySchema: {
			safeParse(input: unknown) {
				return sendMessageSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: async ({ params, body }) => {
			const input = body as {
				readonly requestId: string;
				readonly content: string;
				readonly mode?: MessageMode;
				readonly turnId?: string;
			};
			const result = await service.sendMessage(params.id ?? "", input);
			return jsonResponse(result.status, result.receipt);
		},
	};
}

export function sessionEventsRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/sessions/:id/events",
		mutating: false,
		stream: true,
		allowedDetails: [],
		handler: ({ params, url, request }) =>
			service.openSessionEvents(params.id ?? "", url, request.signal),
	};
}

export function abortSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/abort",
		optionalBody: true,
		bodySchema: {
			safeParse(input: unknown) {
				return abortRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: async ({ params }) => {
			const result = await service.abortSession(params.id ?? "");
			return jsonResponse(200, result);
		},
	};
}

export function closeSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/close",
		optionalBody: true,
		bodySchema: {
			safeParse(input: unknown) {
				return abortRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: async ({ params }) => {
			const session = await service.closeSession(params.id ?? "");
			return jsonResponse(200, { session });
		},
	};
}

export function forkSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/fork",
		optionalBody: true,
		bodySchema: {
			safeParse(input: unknown) {
				return forkRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["nearestSafeSeq", "issues"],
		handler: async ({ params, body }) => {
			const input = body as ForkRequest | undefined;
			const session = await service.forkSession(params.id ?? "", input);
			return jsonResponse(201, { session });
		},
	};
}

export function recoverSessionsBeforeBind(store: Store, authority: Authority): void {
	const createdAt = new Date().toISOString();
	const pending = unitOfWork(store, (tx) =>
		listTurnsByStatus(tx, ["running", "queued"]),
	);
	const bySession = new Map<string, string[]>();
	for (const turn of pending) {
		const list = bySession.get(turn.sessionId) ?? [];
		list.push(turn.id);
		bySession.set(turn.sessionId, list);
	}
	for (const [sessionId, turnIds] of bySession) {
		authority.run(
			"session.recover",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				for (const turnId of turnIds) {
					const turn = findTurnById(tx, turnId);
					if (turn === null) {
						continue;
					}
					if (turn.status === "running") {
						const rev = bumpSessionRev(ctx, tx, sessionId, createdAt, 0);
						updateTurn(ctx, tx, turn.id, { status: "recovering", rev });
						continue;
					}
					if (turn.status === "queued") {
						const notice = appendSessionEntry(ctx, tx, {
							sessionId,
							turnId: turn.id,
							role: "system",
							kind: "notice",
							partial: false,
							payloadJson: JSON.stringify({
								code: "daemon_restart",
								text: "The daemon stopped before this message was sent; it was not sent.",
							}),
							createdAt,
							minRev: 0,
						});
						const rev = bumpSessionRev(ctx, tx, sessionId, createdAt, notice.sessionRev);
						updateTurn(ctx, tx, turn.id, {
							status: "interrupted",
							errorReason: "daemon_restart",
							finishedAt: createdAt,
							rev,
						});
					}
				}
			},
			undefined,
		);
	}
}
