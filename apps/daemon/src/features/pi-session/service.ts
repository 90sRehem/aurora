import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import {
	contextFromUsage,
	deriveAgentState,
	type AgentState,
	type UsageLike,
} from "@aurora/domain";
import {
	DEFAULT_DISPOSABLE_IGNORED,
	DEFAULT_DISPOSABLE_POLICY,
	DEFAULT_SESSION_MODEL,
	DEFAULT_SESSION_THINKING_LEVEL,
	AbortRequestSchema as abortRequestSchema,
	CreateSessionRequestSchema as createSessionSchema,
	ForkRequestSchema as forkRequestSchema,
	HandoffRequestSchema as handoffRequestSchema,
	RunYourselfRequestSchema as runYourselfRequestSchema,
	RunYourselfResultRequestSchema as runYourselfResultRequestSchema,
	UpdateSessionRequestSchema as updateSessionSchema,
	WorktreeReleaseRequestSchema as worktreeReleaseRequestSchema,
	WorktreeDiscardRequestSchema as worktreeDiscardRequestSchema,
	SendMessageRequestSchema as sendMessageSchema,
	EntryPayloadSchemaByKind,
	RESERVED_ENTRY_KINDS,
	SESSION_MODEL_REF_PATTERN,
	type CreateSessionRequest,
	type Entry,
	type HandoffRequest,
	type ModelInfo,
	type RunYourselfRequest,
	type RunYourselfResultRequest,
	type EntryKind,
	type EntryPayload,
	type EntryRole,
	type ForkRequest,
	type MessageMode,
	type MessageReceipt,
	type Session as SessionDto,
	type SessionContextView,
	type ToolStatus,
	type Turn as TurnDto,
	type TurnErrorReason,
	type UpdateSessionRequest,
	type WorktreeDiscardRequest,
	type WorktreeReleaseRequest,
} from "@aurora/contracts";
import type { Authority } from "../../entities/authority";
import {
	approvalToDto,
	findApprovalById,
	insertApproval,
	listPendingApprovals,
	listPendingApprovalsBySource,
	listApprovalsBySource,
	listApprovalsByTurn,
	listApprovedPendingDeliveryApprovals,
	nextApprovalRev,
	resolveApprovalConditional,
	updateApproval,
	type ApprovalDecision,
	type ApprovalRecord,
} from "../../entities/approval";
import type { ProjectRepository } from "../../entities/project";
import {
	appendSessionEntry,
	bumpSessionRev,
	bumpSessionRevQuiet,
	claimHandoffMarker,
	clearHandoffMarker,
	closeSessionForHandoff,
	compareAndSetWorktreeState,
	countEntriesForTurnKind,
	countActiveSessionRows,
	countUserEntriesInTurnBefore,
	findActiveTurn,
	findEntryByExecKey,
	findEntryByExecutorRef,
	findEntryByRequestId,
	findEntryBySeq,
	findFirstUserEntryForTurn,
	findLatestEntryAt,
	findLatestEntryForTurn,
	findSessionById,
	findSessionByExecutorRef,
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
import { gitRunAsync } from "../../shared/git";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { newPrefixedId } from "../../shared/ids";
import type {
	AuroraToolExecuteRequest,
	AuroraToolExecuteResult,
	AuroraToolGateRequest,
	AuroraToolGateResult,
	ProviderExecutor,
	ExecutorEntryInput,
	ExecutorEntryPart,
	ExecutorSettle,
	TurnSink,
} from "../../shared/provider-executor";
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
import {
	EffectIndeterminate,
	shellTarget,
	workspaceTarget,
	type EffectContext,
} from "../../shared/effect-context";
import {
	OPEN_PATH_FLAG,
	createShellRunner,
	createWorktreePool,
	createWorkspaceFs,
	ignoredManifestSensitivePaths,
	openBeneathConstrained,
	openProcFdReadOnly,
	openRootDirectory,
	parseIgnoredManifest,
	serializeIgnoredManifest,
	type ReleaseOutcome,
	type WorktreeLease,
	type WorktreePool,
	type WorktreeSettings,
	type WorkspaceFs,
} from "../../shared/adapters";
import { isDeniedRootPath } from "../../shared/root-deny";
import { isSensitivePath } from "../../shared/sensitive";
import { unitOfWork, type Store, type TxScope } from "../../shared/store";

export type PiSessionLogger = (line: string) => void;

export type PiSessionServiceDeps = {
	readonly store: Store;
	readonly authority: Authority;
	readonly projectRepository: ProjectRepository;
	readonly executor: ProviderExecutor;
	readonly redaction: Redactor;
	readonly heartbeatMs?: number;
	readonly silentCheckMs?: number;
	readonly auditSweepMs?: number;
	readonly getSilentAfterSeconds?: () => number;
	readonly shutdownSignal?: AbortSignal;
	readonly workspaceFs?: WorkspaceFs;
	readonly worktreePool?: WorktreePool;
	readonly getWorktreeSettings?: () => WorktreeSettings;
	readonly profileDir?: string;
	readonly isStopping?: () => boolean;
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

export const HANDOFF_PROMPT =
	"Prepare this session for a clean handoff. Summarize the goal, what was done, what is still open, the key files and decisions, and the next concrete steps. Do not run tools; reply with the summary text only.";

type RuntimeState = {
	activeTurnId: string | null;
	lastActivityAt: string | null;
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
	createSession(input: CreateSessionRequest & { readonly worktree: "isolated" }): Promise<SessionDto>;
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
	handoffSession(id: string, input: HandoffRequest): Promise<{ readonly turnId: string }>;
	runYourself(id: string, input: RunYourselfRequest): Promise<{ readonly operationId: string; readonly command: string; readonly root: string }>;
	runYourselfResult(id: string, operationId: string, input: RunYourselfResultRequest): Promise<{ readonly outcome: "completed" | "failed" }>;
	listModels(): readonly ModelInfo[];
	grantWorktreeRelease(id: string, input: WorktreeReleaseRequest): Promise<SessionDto>;
	grantWorktreeDiscard(
		id: string,
		input: WorktreeDiscardRequest,
	): Promise<{ readonly session: SessionDto; readonly recoveryRef: string }>;
	probeSessionLease(session: SessionRecord): Promise<"live" | "gone" | "error">;
	markSessionWorktreeLost(sessionId: string): void;
	getSessionDiff(id: string): Promise<SessionDiffResponse>;
	recoverWorktrees(): Promise<void>;
	reconcileWorktrees(): Promise<void>;
	forkSession(id: string, input?: ForkRequest): Promise<SessionDto>;
	reconcileRecovering(executorToUse: ProviderExecutor): Promise<void>;
	handleExecutorUnavailable(): void;
	toolGate(request: AuroraToolGateRequest): Promise<AuroraToolGateResult>;
	toolExecute(request: AuroraToolExecuteRequest): Promise<AuroraToolExecuteResult>;
	deliverApproval(approval: ApprovalRecord, decision: ApprovalDecision): Promise<"delivered" | "failed">;
	markApprovalDeliveryFailed(approval: ApprovalRecord, outerTx?: TxScope): void;
	fence(): void;
	closeStreams(): void;
	countActiveSessions(): number;
	onSessionChanged(listener: (session: SessionDto) => void): () => void;
	notifySessionChanged(sessionId: string): void;
	listSnapshotSessions(): readonly SessionDto[];
	hub: SseHub;
	terminateShells(deadlineMs: number): Promise<void>;
	closeExecutor(deadlineMs: number): Promise<void>;
};

function isoNow(now: () => Date): string {
	return now().toISOString();
}

type SessionDtoExtras = {
	readonly pendingApprovals: number;
	readonly activeTurn: { readonly status: string; readonly lastActivityAt: string | null } | null;
	readonly lastFinishedTurn: { readonly status: string; readonly errorReason: string | null } | null;
	readonly context: SessionContextView | null;
	readonly silentAfterSeconds: number;
	readonly nowIso: string;
};

function pickLatestTime(values: readonly (string | null | undefined)[]): string | null {
	let best: string | null = null;
	let bestMs = Number.NEGATIVE_INFINITY;
	for (const value of values) {
		if (value === null || value === undefined || value === "") continue;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > bestMs) {
			bestMs = parsed;
			best = value;
		}
	}
	return best;
}

function toSessionDto(
	session: SessionRecord,
	headSeq: number,
	activeTurnId: string | null,
	extras: SessionDtoExtras,
): SessionDto {
	const agentState: AgentState = deriveAgentState({
		closed: session.status === "closed",
		pendingApprovals: extras.pendingApprovals,
		activeTurn: extras.activeTurn,
		settled: session.settledAt !== null,
		lastFinishedTurn: extras.lastFinishedTurn,
		now: extras.nowIso,
		silentAfterSeconds: extras.silentAfterSeconds,
	});
	const worktree =
		session.worktreeProvider === null
			? null
			: {
					provider: session.worktreeProvider,
					path: session.worktreePath ?? "",
					label: session.worktreeLabel ?? "",
					state: session.worktreeState ?? "leased",
					reason: session.worktreeReason,
				};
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
		settled: session.settledAt !== null,
		agentState,
		context: extras.context,
		worktree,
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

function toolDescriptorsForProject(projectId: string | null): readonly {
	readonly name: string;
	readonly description: string;
	readonly parameters: unknown;
	readonly capability: "read" | "edit" | "shell";
}[] {
	const suggest = {
		name: "suggest_command",
		description: "Suggest one command for the owner to copy or run themselves.",
		parameters: {},
		capability: "read",
	} as const;
	if (projectId === null) {
		return [suggest];
	}
	return [
		{ name: "read", description: "Read a workspace file.", parameters: {}, capability: "read" },
		{ name: "write", description: "Write a workspace file.", parameters: {}, capability: "edit" },
		{ name: "edit", description: "Edit a workspace file.", parameters: {}, capability: "edit" },
		{ name: "bash", description: "Run a shell command.", parameters: {}, capability: "shell" },
		suggest,
	];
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


function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function approvalActionDigest(input: {
	readonly tool: string;
	readonly op: string;
	readonly projectId: string | null;
	readonly path: string | null;
	readonly expectedRevision: string | null;
	readonly argv: readonly string[];
	readonly contentSha256: string;
	readonly root: { readonly kind: "worktree" | "project" | "cwd"; readonly path: string };
}): string {
	const canonical = JSON.stringify({
		tool: input.tool,
		op: input.op,
		projectId: input.projectId,
		path: input.path,
		expectedRevision: input.expectedRevision,
		argv: [...input.argv],
		contentSha256: input.contentSha256,
		root: { kind: input.root.kind, path: input.root.path },
	});
	return sha256Hex(canonical);
}

function approvalRootOf(
	session: SessionRecord,
	projectRoot: string,
): { readonly kind: "worktree" | "project" | "cwd"; readonly path: string } {
	if (session.worktreeProvider !== null) {
		return { kind: "worktree", path: session.worktreePath ?? session.cwd };
	}
	if (session.projectId === null) {
		return { kind: "cwd", path: session.cwd };
	}
	return { kind: "project", path: projectRoot };
}

function approvalDigestRoot(record: ApprovalRecord): { readonly kind: "worktree" | "project" | "cwd"; readonly path: string } | null {
	try {
		const parsed = JSON.parse(record.contextJson) as { root?: unknown } | null;
		if (parsed === null || typeof parsed !== "object") return null;
		const root = (parsed as { root?: unknown }).root;
		if (root === null || typeof root !== "object") return null;
		const raw = root as { kind?: unknown; path?: unknown };
		if (
			(raw.kind === "worktree" || raw.kind === "project" || raw.kind === "cwd") &&
			typeof raw.path === "string"
		) {
			return { kind: raw.kind, path: raw.path };
		}
		return null;
	} catch {
		return null;
	}
}

function unifiedDiff(oldText: string, newText: string, path: string): string {
	if (oldText === newText) {
		return `--- a/${path}\n+++ b/${path}\n`;
	}
	const oldLines = oldText.split("\n");
	const newLines = newText.split("\n");
	let prefix = 0;
	while (
		prefix < oldLines.length &&
		prefix < newLines.length &&
		oldLines[prefix] === newLines[prefix]
	) {
		prefix += 1;
	}
	let oldSuffix = oldLines.length - 1;
	let newSuffix = newLines.length - 1;
	while (
		oldSuffix >= prefix &&
		newSuffix >= prefix &&
		oldLines[oldSuffix] === newLines[newSuffix]
	) {
		oldSuffix -= 1;
		newSuffix -= 1;
	}
	const removed = oldLines.slice(prefix, oldSuffix + 1);
	const added = newLines.slice(prefix, newSuffix + 1);
	const oldStart = prefix + 1;
	const newStart = prefix + 1;
	const lines: string[] = [
		`--- a/${path}`,
		`+++ b/${path}`,
		`@@ -${oldStart},${removed.length} +${newStart},${added.length} @@`,
		...removed.map((line) => `-${line}`),
		...added.map((line) => `+${line}`),
	];
	return lines.join("\n");
}

const MAX_TOOL_OUTPUT_BYTES = 262144;
const TOOL_OUTPUT_TRUNCATION_MARKER = "\n[truncated]";

function capRedactedToolOutput(redactor: Redactor, text: string): string {
	const redacted = redactor.redact(text);
	if (Buffer.byteLength(redacted, "utf8") <= MAX_TOOL_OUTPUT_BYTES) {
		return redacted;
	}
	const markerBytes = Buffer.byteLength(TOOL_OUTPUT_TRUNCATION_MARKER, "utf8");
	const budget = MAX_TOOL_OUTPUT_BYTES - markerBytes;
	let low = 0;
	let high = redacted.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(redacted.slice(0, mid), "utf8") <= budget) {
			low = mid;
		} else {
			high = mid - 1;
		}
	}
	return `${redacted.slice(0, low)}${TOOL_OUTPUT_TRUNCATION_MARKER}`;
}

type ParsedToolArguments = {
	readonly path: string;
	readonly content?: string;
	readonly oldText?: string;
	readonly newText?: string;
	readonly command?: string;
};

function parseToolArguments(
	toolName: string,
	args: Record<string, unknown>,
): ParsedToolArguments | null {
	if (toolName === "bash") {
		if (typeof args.command !== "string") {
			return null;
		}
		if (args.command.length > 65536) {
			return null;
		}
		return { path: ".", command: args.command };
	}
	if (typeof args.path !== "string" || args.path === "") {
		return null;
	}
	if (toolName === "read") {
		return { path: args.path };
	}
	if (toolName === "write") {
		if (typeof args.content !== "string") {
			return null;
		}
		return { path: args.path, content: args.content };
	}
	if (toolName === "edit") {
		if (typeof args.oldText !== "string" || typeof args.newText !== "string") {
			return null;
		}
		return { path: args.path, oldText: args.oldText, newText: args.newText };
	}
	return null;
}

function toolCapabilityOf(toolName: string): "read" | "edit" | "shell" | null {
	if (toolName === "read") return "read";
	if (toolName === "write" || toolName === "edit") return "edit";
	if (toolName === "bash") return "shell";
	return null;
}

function toolOpOf(toolName: string): string {
	if (toolName === "write") return "write";
	if (toolName === "edit") return "edit";
	if (toolName === "bash") return "shell";
	return "read";
}

function toolContentSha(toolName: string, parsed: ParsedToolArguments): string {
	if (toolName === "write") {
		return sha256Hex(parsed.content ?? "");
	}
	if (toolName === "edit") {
		return sha256Hex(
			JSON.stringify({ oldText: parsed.oldText ?? "", newText: parsed.newText ?? "" }),
		);
	}
	return sha256Hex("");
}


function sessionGitPointer(worktreePath: string): string | null {
	try {
		const gitPath = `${worktreePath}/.git`;
		const info = lstatSync(gitPath);
		if (info.isDirectory()) return gitPath;
		if (!info.isFile() && !info.isSymbolicLink()) return null;
		const text = readFileSync(gitPath, "utf8");
		const match = text.match(/^gitdir:\s*(.+)$/m);
		const target = match?.[1]?.trim() ?? "";
		if (target === "") return null;
		return target.startsWith("/") ? target : `${worktreePath}/${target}`;
	} catch {
		return null;
	}
}

function verifySessionWorktreeIdentity(session: SessionRecord): void {
	if (
		session.worktreePath === null ||
		session.worktreeRootIdentity === null ||
		session.worktreeGitDir === null
	) {
		throw new AppError(
			"project_root_changed",
			"The session worktree is no longer the leased repository.",
			409,
		);
	}
	let stats: ReturnType<typeof statSync>;
	try {
		stats = statSync(session.worktreePath, { bigint: true });
	} catch {
		throw new AppError(
			"project_root_changed",
			"The session worktree is no longer the leased repository.",
			409,
		);
	}
	if (!stats.isDirectory()) {
		throw new AppError(
			"project_root_changed",
			"The session worktree is no longer the leased repository.",
			409,
		);
	}
	const identity =
		stats.birthtimeNs === 0n
			? String(stats.ino)
			: `${stats.ino}:${stats.birthtimeNs}`;
	if (identity !== session.worktreeRootIdentity) {
		throw new AppError(
			"project_root_changed",
			"The session worktree is no longer the leased repository.",
			409,
		);
	}
	const pointer = sessionGitPointer(session.worktreePath);
	if (pointer === null || pointer !== session.worktreeGitDir) {
		throw new AppError(
			"project_root_changed",
			"The session worktree is no longer the leased repository.",
			409,
		);
	}
}


function sessionWorktreeLease(session: SessionRecord): WorktreeLease {
if (
	session.worktreeProvider === null ||
	session.worktreePath === null ||
	session.worktreeLeaseId === null ||
	session.worktreeLeaseHolder === null ||
	session.worktreeRootIdentity === null ||
	session.worktreeGitDir === null ||
	session.worktreeCommonDir === null
) {
	throw new AppError("worktree_not_preserved", "The session worktree is unavailable.", 409);
}
return {
	provider: session.worktreeProvider,
	projectId: session.projectId ?? "",
	sessionId: session.id,
	path: session.worktreePath,
	label: session.worktreeLabel ?? "",
	leaseId: session.worktreeLeaseId,
	leaseHolder: session.worktreeLeaseHolder,
	rootIdentity: session.worktreeRootIdentity,
	gitDir: session.worktreeGitDir,
	commonDir: session.worktreeCommonDir,
	baseSha: session.worktreeBaseSha ?? "",
	ignoredManifest: parseIgnoredManifest(session.worktreeIgnoredManifest),
};
}

function throwWorktreeOutcome(outcome: ReleaseOutcome): void {
	if (outcome.kind === "confirm_required") {
		throw new AppError("confirm_required", "Confirmation is required.", 409, {
			...(outcome.body as unknown as Record<string, unknown>),
			body: outcome.body,
		});
	}
	if (outcome.kind === "state_changed") {
		throw new AppError("state_changed", "The worktree changed during confirmation.", 409, {
			...(outcome.body as unknown as Record<string, unknown>),
			body: outcome.body,
		});
	}
	if (outcome.kind === "nested_repository") {
		throw new AppError("nested_repository", "A nested repository blocks this operation.", 409, {
			paths: outcome.paths,
			nestedRepositories: outcome.paths,
		});
	}
	if (outcome.kind === "too_many_ignored") {
		throw new AppError("too_many_ignored", "Too many ignored entries to confirm.", 409, {
			count: outcome.count,
		});
	}
	if (outcome.kind === "worktree_in_use") {
		throw new AppError("worktree_in_use", "The worktree is in use.", 409);
	}
	if (outcome.kind === "confirm_mismatch") {
		throw new AppError("confirm_mismatch", "The confirmed path does not match.", 400);
	}
	if (outcome.kind === "discard_failed") {
		throw new AppError("worktree_discard_failed", "The worktree discard failed.", 502, {
			reason: outcome.reason,
		});
	}
	if (outcome.kind === "preserved") {
		throw new AppError("worktree_not_preserved", "The worktree was not released.", 409, {
			reason: outcome.reason,
		});
	}
	if (outcome.kind === "ready") {
		throw new AppError("invalid_request", "The worktree request is incomplete.", 400);
	}
}


export type SessionDiffFile = {
	readonly path: string;
	readonly status: "M" | "A" | "D" | "R" | "?";
	readonly added: number;
	readonly removed: number;
	readonly binary: boolean;
	readonly contentOmitted: "sensitive" | "symlink" | "not_regular" | null;
};

export type SessionDiffResponse = {
	readonly files: readonly SessionDiffFile[];
	readonly unifiedDiff: string;
	readonly truncated: boolean;
	readonly worktreePath: string | null;
	readonly root: {
		readonly kind: "worktree" | "project" | "cwd";
		readonly path: string;
		readonly label: string;
	};
	readonly base: { readonly sha: string };
	readonly head: { readonly sha: string };
};

const DIFF_DEADLINE_MS = 5000;
const DIFF_MAX_FILES = 300;
const DIFF_FILE_CAP_BYTES = 64 * 1024;
const DIFF_GLOBAL_CAP_BYTES = 256 * 1024;
const DIFF_UNTRACKED_READ_CAP = 64 * 1024;

function diffUnavailable(reason: "no_git_root" | "worktree_released" | "worktree_lost"): AppError {
	return new AppError("diff_unavailable", "The diff is unavailable.", 409, { reason });
}

function diffTimeout(): AppError {
	return new AppError("diff_timeout", "The git diff timed out.", 503);
}

function parseNameStatusZ(stdout: string): readonly {
	readonly path: string;
	readonly oldPath?: string;
	readonly status: "M" | "A" | "D" | "R";
}[] {
	const tokens = stdout.split("\0");
	const files: Array<{ path: string; oldPath?: string; status: "M" | "A" | "D" | "R" }> = [];
	let index = 0;
	while (index < tokens.length) {
		const codeToken = tokens[index] ?? "";
		if (codeToken === "") {
			index += 1;
			continue;
		}
		const code = codeToken[0] ?? "";
		if (code === "R" || code === "C") {
			const oldPath = tokens[index + 1] ?? "";
			const next = tokens[index + 2] ?? "";
			if (next !== "") {
				files.push({
					path: next,
					...(oldPath === "" ? {} : { oldPath }),
					status: "R",
				});
			}
			index += 3;
			continue;
		}
		const path = tokens[index + 1] ?? "";
		if (path !== "") {
			files.push({
				path,
				status: code === "A" ? "A" : code === "D" ? "D" : "M",
			});
		}
		index += 2;
	}
	return files;
}

function parseNumstatZ(stdout: string): ReadonlyMap<string, { added: number; removed: number; binary: boolean }> {
	const tokens = stdout.split("\0");
	const stats = new Map<string, { added: number; removed: number; binary: boolean }>();
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index] ?? "";
		index += 1;
		if (token === "") continue;
		const parts = token.split("\t");
		if (parts.length < 3) continue;
		let path = parts[2] ?? "";
		if (path === "") {
			path = tokens[index + 1] ?? "";
			index += 2;
		}
		const addedRaw = parts[0] ?? "0";
		const removedRaw = parts[1] ?? "0";
		const binary = addedRaw === "-" || removedRaw === "-";
		stats.set(path, {
			added: binary ? 0 : Number(addedRaw) || 0,
			removed: binary ? 0 : Number(removedRaw) || 0,
			binary,
		});
	}
	return stats;
}

function splitDiffSections(text: string): string[] {
	const lines = text.split("\n");
	const sections: string[] = [];
	let current: string[] = [];
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (current.length > 0) sections.push(current.join("\n"));
			current = [line];
		} else if (current.length > 0) {
			current.push(line);
		}
	}
	if (current.length > 0) sections.push(current.join("\n"));
	return sections;
}

function sectionPathOf(section: string): string | null {
	for (const line of section.split("\n")) {
		if (line.startsWith("rename to ")) return line.slice("rename to ".length).trim();
		if (line.startsWith("+++ b/")) return line.slice("+++ b/".length).trim();
		if (line.startsWith("--- a/")) return line.slice("--- a/".length).trim();
	}
	return null;
}

function capDiffSection(
	section: string,
	maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
	if (Buffer.byteLength(section, "utf8") <= maxBytes) {
		return { text: section, truncated: false };
	}
	const lines = section.split("\n");
	const header: string[] = [];
	const hunks: string[][] = [];
	let current: string[] | null = null;
	for (const line of lines) {
		if (line.startsWith("@@")) {
			if (current !== null) hunks.push(current);
			current = [line];
		} else if (current === null) {
			header.push(line);
		} else {
			current.push(line);
		}
	}
	if (current !== null) hunks.push(current);
	const headerText = header.join("\n");
	if (Buffer.byteLength(headerText, "utf8") > maxBytes) {
		return { text: headerText, truncated: true };
	}
	let out = headerText;
	let outBytes = Buffer.byteLength(out, "utf8");
	let truncated = false;
	for (const hunk of hunks) {
		const prefix = out === "" ? "" : "\n";
		const hunkText = `${prefix}${hunk.join("\n")}`;
		const hunkBytes = Buffer.byteLength(hunkText, "utf8");
		if (outBytes + hunkBytes <= maxBytes) {
			out += hunkText;
			outBytes += hunkBytes;
			continue;
		}
		const remaining = maxBytes - outBytes;
		if (remaining > 0) {
			const keptLines: string[] = [];
			let used = 0;
			for (const line of hunk) {
				const lineText = keptLines.length === 0 ? `${prefix}${line}` : `\n${line}`;
				const bytes = Buffer.byteLength(lineText, "utf8");
				if (used + bytes > remaining) break;
				keptLines.push(line);
				used += bytes;
			}
			if (keptLines.length > 0) {
				out += `${prefix}${keptLines.join("\n")}`;
			}
		}
		truncated = true;
		break;
	}
	return { text: out, truncated };
}


const SUGGEST_MAX_CHARS = 2000;
const SUGGEST_FORBIDDEN = /[\p{Cc}\p{Cf}\u2028\u2029\uFEFF]/u;

function suggestFieldValid(value: unknown): value is string {
	if (typeof value !== "string") return false;
	if (Array.from(value).length > SUGGEST_MAX_CHARS) return false;
	return !SUGGEST_FORBIDDEN.test(value);
}

function validateSuggestArguments(
	argumentsRecord: Record<string, unknown>,
	redaction: Redactor,
): "invalid_command" | "suggest_redacted" | null {
	const command = argumentsRecord.command;
	if (!suggestFieldValid(command)) return "invalid_command";
	if (
		argumentsRecord.explanation !== undefined &&
		!suggestFieldValid(argumentsRecord.explanation)
	) {
		return "invalid_command";
	}
	if (redaction.redact(command) !== command) return "suggest_redacted";
	return null;
}

function handoffSummaryText(
	finalEntry: ExecutorEntryInput | undefined,
	redaction: Redactor,
): string {
	if (finalEntry === undefined) {
		return "";
	}
	let summary = "";
	for (const part of finalEntry.parts) {
		if (part.role !== "assistant" || part.kind !== "message") continue;
		const payload = part.payload;
		if (
			payload !== null &&
			typeof payload === "object" &&
			typeof (payload as { readonly text?: unknown }).text === "string"
		) {
			summary = (payload as { readonly text: string }).text;
		}
	}
	return redaction.redact(summary).slice(0, 8000);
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
	const sessionChangeListeners = new Set<(session: SessionDto) => void>();
	const lastAgentState = new Map<string, AgentState>();
	let silentTimer: ReturnType<typeof setInterval> | null = null;
	let auditSweepTimer: ReturnType<typeof setInterval> | null = null;
	const silentAfterSeconds = (): number => deps.getSilentAfterSeconds?.() ?? 120;
	const turnSessions = new Map<string, string>();
	const locks = new Map<string, Promise<void>>();
	const pendingSteers = new Map<
		string,
		{ readonly sessionId: string; readonly turnId: string; readonly content: string; readonly requestId: string }
	>();
	let fenced = false;
	const profileDir = deps.profileDir ?? process.env.AURORA_DATA_DIR ?? "/tmp/aurora";
	const profileTag = sha256Hex(profileDir).slice(0, 12);
	const worktreeSettings = (): WorktreeSettings =>
		deps.getWorktreeSettings?.() ?? {
			disposableIgnored: [...DEFAULT_DISPOSABLE_IGNORED],
			disposablePolicy: DEFAULT_DISPOSABLE_POLICY,
		};
	const worktreePool = deps.worktreePool ?? createWorktreePool();
	const leaseProbeCache = new Map<string, { readonly at: number; readonly leaseId: string }>();
	const sessionShellWork = new Map<string, Set<Promise<unknown>>>();
	const turnWrittenFiles = new Map<string, Set<string>>();
	const resolveProjectRoot = (projectId: string | null, sessionId?: string | null) => {
		if (projectId === null) {
			return null;
		}
		const project = unitOfWork(store, (tx) => projectRepository.findById(tx, projectId));
		if (project === null) return null;
		if (sessionId !== undefined && sessionId !== null && sessionId !== "") {
			const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
			if (session !== null && session.projectId === projectId && session.worktreeProvider !== null) {
				if (
					session.status !== "open" ||
					session.worktreeState !== "leased" ||
					session.worktreePath === null ||
					session.worktreeRootIdentity === null ||
					session.worktreeGitDir === null
				) {
					return null;
				}
				return {
					rootPath: session.worktreePath,
					rootIdentity: session.worktreeRootIdentity,
					gitDir: session.worktreeGitDir,
					commonDir: session.worktreeCommonDir,
					worktree: {
						provider: session.worktreeProvider,
						leaseId: session.worktreeLeaseId ?? "",
						leaseHolder: session.worktreeLeaseHolder ?? "",
					},
				};
			}
		}
		return { rootPath: project.rootPath, rootIdentity: project.rootIdentity };
	};
	function logLine(line: string): void {
		logger(sanitizeMessage(redaction.redact(line)));
	}

	const workspaceFs =
		deps.workspaceFs ??
		createWorkspaceFs({
			resolveProject: resolveProjectRoot,
			getDisposableBlocked: () => {
				const settings = worktreeSettings();
				return settings.disposablePolicy === "keep" ? settings.disposableIgnored : [];
			},
			logger: (line) => logLine(line),
		});
	const shellRunner = createShellRunner({
		resolveProject: resolveProjectRoot,
		redactor: redaction,
		logger: (line) => logLine(line),
	});
	const runShell = shellRunner.run.bind(shellRunner);
	const sessionToolControllers = new Map<string, Set<AbortController>>();

	function abortToolCallsForSession(sessionId: string): void {
		const controllers = sessionToolControllers.get(sessionId);
		if (controllers === undefined) {
			return;
		}
		sessionToolControllers.delete(sessionId);
		for (const controller of controllers) {
			controller.abort();
		}
	}

	function abortAllToolCalls(): void {
		for (const sessionId of Array.from(sessionToolControllers.keys())) {
			abortToolCallsForSession(sessionId);
		}
	}

	function shutdownRequested(): boolean {
		return fenced || deps.shutdownSignal?.aborted === true;
	}

	deps.shutdownSignal?.addEventListener("abort", abortAllToolCalls, { once: true });

	function runtimeFor(sessionId: string): RuntimeState {
		const existing = runtimes.get(sessionId);
		if (existing !== undefined) {
			return existing;
		}
		const created: RuntimeState = {
			activeTurnId: null,
			lastActivityAt: null,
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
		runtime.lastActivityAt = isoNow(now);
	}

	function nextTransientRev(sessionId: string): number {
		const runtime = runtimeFor(sessionId);
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		const stored = session?.rev ?? 0;
		runtime.transientRev = Math.max(runtime.transientRev, stored) + 1;
		return runtime.transientRev;
	}

	function computeDtoExtras(
		tx: TxScope,
		session: SessionRecord,
		runtimeActivityAt: string | null,
	): SessionDtoExtras {
		const pendingApprovals = listPendingApprovalsBySource(tx, "session", session.id).length;
		const active = findActiveTurn(tx, session.id);
		const queued = active === null ? (listQueuedTurns(tx, session.id)[0] ?? null) : null;
		const latestEntryAt = findLatestEntryAt(tx, session.id);
		let activeTurn: SessionDtoExtras["activeTurn"] = null;
		if (active !== null) {
			activeTurn = {
				status: active.status,
				lastActivityAt: pickLatestTime([
					latestEntryAt,
					runtimeActivityAt,
					active.startedAt,
					active.createdAt,
				]),
			};
		} else if (queued !== null) {
			activeTurn = {
				status: queued.status,
				lastActivityAt: pickLatestTime([latestEntryAt, runtimeActivityAt, queued.createdAt]),
			};
		}
		const turns = listTurns(tx, session.id);
		const finished = turns
			.filter(
				(turn) =>
					turn.status === "confirmed" ||
					turn.status === "interrupted" ||
					turn.status === "refused",
			)
			.toSorted((left, right) => {
				const leftAt = left.finishedAt ?? left.createdAt;
				const rightAt = right.finishedAt ?? right.createdAt;
				if (leftAt === rightAt) return left.id.localeCompare(right.id);
				return leftAt < rightAt ? -1 : 1;
			});
		const last = finished[finished.length - 1] ?? null;
		const lastFinishedTurn =
			last === null ? null : { status: last.status, errorReason: last.errorReason };
		const confirmedWithUsage = turns
			.filter((turn) => turn.status === "confirmed" && turn.usageJson !== null)
			.toSorted((left, right) => {
				const leftAt = left.finishedAt ?? left.createdAt;
				const rightAt = right.finishedAt ?? right.createdAt;
				if (leftAt === rightAt) return left.id.localeCompare(right.id);
				return leftAt < rightAt ? -1 : 1;
			});
		const lastUsageTurn = confirmedWithUsage[confirmedWithUsage.length - 1] ?? null;
		let context: SessionContextView | null = null;
		if (lastUsageTurn !== null && lastUsageTurn.usageJson !== null) {
			try {
				const parsed = JSON.parse(lastUsageTurn.usageJson) as unknown;
				const usage = parsed as UsageLike | null;
				const info =
					executor.modelInfo(lastUsageTurn.modelRef) ?? executor.modelInfo(session.modelRef);
				context = contextFromUsage(usage, info?.contextWindow ?? null);
			} catch {
				context = null;
			}
		}
		return {
			pendingApprovals,
			activeTurn,
			lastFinishedTurn,
			context,
			silentAfterSeconds: silentAfterSeconds(),
			nowIso: isoNow(now),
		};
	}

	function buildSessionDtoInTx(
		tx: TxScope,
		session: SessionRecord,
		headSeq: number,
		activeTurnId: string | null,
		runtimeActivityAt: string | null,
	): SessionDto {
		const extras = computeDtoExtras(tx, session, runtimeActivityAt);
		return toSessionDto(session, headSeq, activeTurnId, extras);
	}

	function sessionDtoById(id: string): SessionDto | null {
		return unitOfWork(store, (tx) => {
			const session = findSessionById(tx, id);
			if (session === null) return null;
			const headSeq = maxEntrySeq(tx, id);
			const active = findActiveTurn(tx, id);
			return buildSessionDtoInTx(
				tx,
				session,
				headSeq,
				active?.id ?? null,
				runtimes.get(id)?.lastActivityAt ?? null,
			);
		});
	}

	function broadcastSession(id: string): void {
		const dto = sessionDtoById(id);
		if (dto === null) return;
		lastAgentState.set(id, dto.agentState);
		for (const listener of Array.from(sessionChangeListeners)) {
			try {
				listener(dto);
			} catch (error) {
				logLine(
					`session_listener_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
	}

	function maybeNotifyAgentState(id: string): void {
		const dto = sessionDtoById(id);
		if (dto === null) return;
		const previous = lastAgentState.get(id);
		if (previous === undefined) {
			lastAgentState.set(id, dto.agentState);
			return;
		}
		if (previous === dto.agentState) return;
		lastAgentState.set(id, dto.agentState);
		for (const listener of Array.from(sessionChangeListeners)) {
			try {
				listener(dto);
			} catch (error) {
				logLine(
					`session_listener_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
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

	async function probeSessionLease(session: SessionRecord): Promise<"live" | "gone" | "error"> {
		if (session.worktreeProvider === null) return "live";
		if (session.projectId === null || session.worktreePath === null) return "error";
		const project = unitOfWork(store, (tx) => projectRepository.findById(tx, session.projectId ?? ""));
		if (project === null) return "error";
		const leaseId = session.worktreeLeaseId ?? "";
		const cached = leaseProbeCache.get(session.id);
		const nowMs = now().getTime();
		if (
			cached !== undefined &&
			cached.leaseId === leaseId &&
			nowMs - cached.at < 2000
		) {
			return "live";
		}
		try {
			const liveness = await worktreePool.probe({
				provider: session.worktreeProvider,
				projectRoot: project.rootPath,
				path: session.worktreePath,
				leaseId,
				leaseHolder: session.worktreeLeaseHolder ?? "",
				env: process.env,
			});
			if (liveness === "live") {
				leaseProbeCache.set(session.id, { at: nowMs, leaseId });
			} else {
				leaseProbeCache.delete(session.id);
			}
			return liveness;
		} catch {
			return "error";
		}
	}

	async function preflightSessionRoot(session: SessionRecord): Promise<void> {
		if (session.worktreeProvider === null) return;
		if (
			session.status !== "open" ||
			session.worktreeState !== "leased" ||
			session.worktreePath === null
		) {
			throw new AppError(
				"worktree_unavailable",
				"The session worktree is not available.",
				409,
			);
		}
		const liveness = await probeSessionLease(session);
		if (liveness === "gone") {
			markSessionWorktreeLost(session.id);
			throw new AppError(
				"worktree_lost",
				"The worktree lease is gone.",
				409,
			);
		}
		if (liveness === "error") {
			throw new AppError("root_unavailable", "The session root is unavailable.", 409);
		}
		verifySessionWorktreeIdentity(session);
	}

	function appendWorktreeNotice(
		sessionId: string,
		code: string,
		text: string,
		turnId: string | null = null,
	): void {
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		const entry = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) =>
				appendSessionEntry(ctx, tx, {
					sessionId,
					turnId,
					role: "system",
					kind: "notice",
					partial: false,
					payloadJson: JSON.stringify({
						code: redaction.redact(code),
						text: redaction.redact(text),
					}),
					createdAt,
					minRev: runtime.transientRev,
				}).entry,
			undefined,
		);
		touchRuntimeRev(sessionId, entry.rev);
		publishEntry(sessionId, entry);
	}

	function markSessionWorktreeLost(sessionId: string): void {
		leaseProbeCache.delete(sessionId);
		const existing = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (
			existing === null ||
			existing.worktreeProvider === null ||
			existing.worktreeState === "lost"
		) {
			return;
		}
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		let activeTurnId: string | null = null;
		const outcome = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(
				ctx,
				tx,
			): {
				readonly entries: readonly SessionEntryRecord[];
				readonly turns: readonly SessionTurnRecord[];
				readonly activeTurnId: string | null;
			} | null => {
				const current = findSessionById(tx, sessionId);
				if (current === null || current.worktreeState === "lost") return null;
				const entries: SessionEntryRecord[] = [];
				const turns: SessionTurnRecord[] = [];
				let minRev = runtime.transientRev;
				const active = findActiveTurn(tx, sessionId);
				if (active !== null) {
					const notice = appendSessionEntry(ctx, tx, {
						sessionId,
						turnId: active.id,
						role: "system",
						kind: "notice",
						partial: false,
						payloadJson: JSON.stringify({
							code: "worktree_lost",
							text: "A worktree desta sessão foi devolvida ou reutilizada fora do Aurora; nada foi escrito.",
						}),
						createdAt,
						minRev,
					});
					entries.push(notice.entry);
					minRev = Math.max(minRev, notice.sessionRev);
					const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
					minRev = Math.max(minRev, turnRev);
					updateTurn(ctx, tx, active.id, {
						status: "interrupted",
						errorReason: "worktree_lost",
						finishedAt: createdAt,
						rev: turnRev,
					});
					expireApprovalsForTurn(tx, active.id, "turn_ended");
					const updated = findTurnById(tx, active.id);
					if (updated !== null) turns.push(updated);
					activeTurnId = active.id;
				}
				for (const queued of listQueuedTurns(tx, sessionId)) {
					const notice = appendSessionEntry(ctx, tx, {
						sessionId,
						turnId: queued.id,
						role: "system",
						kind: "notice",
						partial: false,
						payloadJson: JSON.stringify({
							code: "worktree_lost",
							text: "This message was not sent because the worktree lease is gone.",
						}),
						createdAt,
						minRev,
					});
					entries.push(notice.entry);
					minRev = Math.max(minRev, notice.sessionRev);
					const queuedRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
					minRev = Math.max(minRev, queuedRev);
					updateTurn(ctx, tx, queued.id, {
						status: "interrupted",
						errorReason: "worktree_lost",
						finishedAt: createdAt,
						rev: queuedRev,
					});
					const updatedQueued = findTurnById(tx, queued.id);
					if (updatedQueued !== null) turns.push(updatedQueued);
				}
				const lostSessionRow = findSessionById(tx, sessionId);
				if (lostSessionRow !== null && lostSessionRow.handoffTurnId !== null) {
					const handoffFailed = appendSessionEntry(ctx, tx, {
						sessionId,
						turnId: null,
						role: "system",
						kind: "notice",
						partial: false,
						payloadJson: JSON.stringify({
							code: "handoff_failed",
							reason: "turn_failed",
							text: "Handoff falhou (worktree_lost); nada foi criado.",
						}),
						createdAt,
						minRev,
					});
					entries.push(handoffFailed.entry);
					minRev = Math.max(minRev, handoffFailed.sessionRev);
					clearHandoffMarker(ctx, tx, sessionId, lostSessionRow.handoffTurnId);
				}
				const changed = compareAndSetWorktreeState(ctx, tx, sessionId, {
					fromStates: ["leased", "releasing", "discarding", "preserved"],
					toState: "lost",
					reason: null,
				});
				if (changed === 0) {
					updateSession(ctx, tx, sessionId, { worktreeState: "lost", worktreeReason: null });
				}
				const finalRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
				void finalRev;
				return { entries, turns, activeTurnId };
			},
			undefined,
		);
		if (outcome === null) return;
		for (const entry of outcome.entries) publishEntry(sessionId, entry);
		for (const turn of outcome.turns) {
			publishTurn(sessionId, turn);
			clearTurnRuntime(sessionId, turn.id);
			runtime.acceptedStatus.delete(turn.id);
		}
		if (activeTurnId !== null && existing.executorRef !== null) {
			void executor.abort(existing.executorRef).catch(() => {
				// The executor may already be gone.
			});
		}
		broadcastSession(sessionId);
	}

	function sharedOpenCwd(sessionId: string, worktreePath: string): boolean {
		return unitOfWork(store, (tx) =>
			listSessionRecords(tx).some(
				(session) =>
					session.id !== sessionId &&
					session.status === "open" &&
					(session.cwd === worktreePath || session.cwd.startsWith(`${worktreePath}/`)),
			),
		);
	}

	async function waitForSessionShells(sessionId: string, timeoutMs = 5000): Promise<void> {
		const pending = sessionShellWork.get(sessionId);
		if (pending === undefined || pending.size === 0) return;
		await Promise.race([
			Promise.allSettled(pending),
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	}

	async function applyReleaseOutcome(
		sessionId: string,
		outcome: ReleaseOutcome,
	): Promise<void> {
		if (outcome.kind !== "released" && outcome.kind !== "preserved") return;
		const state = outcome.kind === "released" ? "released" : "preserved";
		const reason =
			outcome.kind === "released"
				? outcome.reason === "released"
					? null
					: outcome.reason
				: outcome.reason;
			const createdAt = isoNow(now);
			authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				updateSession(ctx, tx, sessionId, {
					worktreeState: state,
					worktreeReason: reason,
				});
				bumpSessionRev(ctx, tx, sessionId, createdAt, runtimeFor(sessionId).transientRev);
			},
			undefined,
		);
		leaseProbeCache.delete(sessionId);
		const removed =
			outcome.kind === "released" || outcome.kind === "preserved"
				? (outcome.removedIgnored ?? [])
				: [];
		if (removed.length > 0) {
			logLine(`worktree_ignored_removed_by_driver: ${removed.join(", ")}`);
			appendWorktreeNotice(
				sessionId,
				"worktree_ignored_removed_by_driver",
				`The driver removed ignored files: ${removed.join(", ")}`,
			);
		}
		broadcastSession(sessionId);
	}

	async function releaseWorktreeExternal(
		session: SessionRecord,
		projectRoot: string,
		options: {
			readonly origin: "operator" | "system";
			readonly discardIgnored?: boolean;
			readonly confirmDigest?: string;
		},
	): Promise<ReleaseOutcome> {
		const lease = sessionWorktreeLease(session);
		const sharedCwd = sharedOpenCwd(session.id, lease.path);
		return await authority.runExternal(
			"worktree.release",
			{
				origin: options.origin,
				projectId: session.projectId,
				sessionId: session.id,
			},
			async (permit) =>
				await worktreePool.release(permit, {
					projectId: session.projectId ?? "",
					sessionId: session.id,
					projectRoot,
					profileDir,
					lease,
					settings: worktreeSettings(),
					sharedCwd,
					discardIgnored: options.discardIgnored,
					confirmDigest: options.confirmDigest,
					env: process.env,
					now: () => now().getTime(),
				}),
		);
	}

	function redactAcquireError(error: unknown): AppError {
		if (error instanceof AppError && error.code === "worktree_acquire_failed") {
			const diagnostic = typeof error.details.diagnostic === "string"
				? redaction.redact(error.details.diagnostic).slice(-2048)
				: "";
			return new AppError(error.code, error.message, error.httpStatus, {
				detail: typeof error.details.detail === "string" ? error.details.detail : "driver_failed",
				diagnostic,
			});
		}
		return error instanceof AppError
			? error
			: new AppError("worktree_acquire_failed", "The worktree could not be acquired.", 502, {
					detail: "driver_failed",
					diagnostic: redaction.redact(error instanceof Error ? error.message : String(error)),
				});
	}

	async function acquireLeaseForSession(
		project: { readonly id: string; readonly rootPath: string; readonly defaultBranch: string },
		sessionId: string,
	): Promise<WorktreeLease> {
		try {
			return await authority.runExternal(
				"worktree.acquire",
				{ origin: "operator", projectId: project.id, sessionId },
				async (permit) =>
					await worktreePool.acquire(permit, {
						projectId: project.id,
						sessionId,
						projectRoot: project.rootPath,
						defaultBranch: project.defaultBranch,
						profileDir,
						profileTag,
						settings: worktreeSettings(),
						env: process.env,
					}),
			);
		} catch (error) {
			throw redactAcquireError(error);
		}
	}

	async function releaseLeaseAfterInsertFailure(
		lease: WorktreeLease,
		projectId: string,
		sessionId: string,
	): Promise<void> {
		try {
			const outcome = await authority.runExternal(
				"worktree.release",
				{ origin: "operator", projectId, sessionId },
				async (permit) =>
					await worktreePool.release(permit, {
						projectId,
						sessionId,
						projectRoot: (() => {
							const project = unitOfWork(store, (tx) => projectRepository.findById(tx, projectId));
							return project?.rootPath ?? "";
						})(),
						profileDir,
						lease,
						settings: worktreeSettings(),
						sharedCwd: false,
						env: process.env,
						now: () => now().getTime(),
					}),
			);
			if (outcome.kind !== "released") {
				logLine(`worktree_orphan_preserved: ${lease.path}`);
			}
		} catch (error) {
			logLine(`worktree_orphan_preserved: ${lease.path}`);
			logLine(
				`worktree_orphan_release_failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	function resolveConflictingWorktrees(
		ctx: EffectContext,
		tx: TxScope,
		lease: WorktreeLease,
		createdAt: string,
	): { readonly lostSessionIds: readonly string[]; readonly releasedSessionIds: readonly string[] } {
		const liveStates = new Set(["leased", "releasing", "discarding", "preserved"]);
		const lostSessionIds: string[] = [];
		const releasedSessionIds: string[] = [];
		for (const other of listSessionRecords(tx)) {
			if (
				other.status === "open" &&
				other.worktreeState === "leased" &&
				other.worktreeLeaseId === lease.leaseId &&
				other.id !== lease.sessionId
			) {
				// Same lease id on another open session is not expected from the driver;
				// the unique live-lease index will reject the insert.
				continue;
			}
			if (
				!liveStates.has(other.worktreeState ?? "") ||
				(other.worktreePath !== lease.path && other.worktreeLeaseId !== lease.leaseId)
			) {
				continue;
			}
			if (other.status === "open") {
				updateSession(ctx, tx, other.id, {
					worktreeState: "lost",
					worktreeReason: null,
				});
				const active = findActiveTurn(tx, other.id);
				if (active !== null) {
					const rev = bumpSessionRev(ctx, tx, other.id, createdAt, 0);
					updateTurn(ctx, tx, active.id, {
						status: "interrupted",
						errorReason: "worktree_lost",
						finishedAt: createdAt,
						rev,
					});
					expireApprovalsForTurn(tx, active.id, "turn_ended");
				}
				lostSessionIds.push(other.id);
			} else {
				updateSession(ctx, tx, other.id, {
					worktreeState: "released",
					worktreeReason: "external_return",
				});
				bumpSessionRev(ctx, tx, other.id, createdAt, 0);
				releasedSessionIds.push(other.id);
			}
		}
		return { lostSessionIds, releasedSessionIds };
	}

	async function releaseWorktreeInBackground(
		sessionId: string,
		options: { readonly discardIgnored?: boolean; readonly confirmDigest?: string } = {},
	): Promise<void> {
		try {
			const outcome = await withSessionLock(sessionId, async () => {
				const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
				if (session === null || session.worktreeProvider === null) return null;
				if (session.projectId === null) return null;
				const project = unitOfWork(store, (tx) =>
					projectRepository.findById(tx, session.projectId ?? ""),
				);
				if (project === null) {
					await applyReleaseOutcome(sessionId, {
						kind: "preserved",
						reason: "project_missing",
					});
					return null;
				}
				return await releaseWorktreeExternal(session, project.rootPath, {
					origin: "system",
					discardIgnored: options.discardIgnored,
					confirmDigest: options.confirmDigest,
				});
			});
			if (outcome !== null) {
				if (outcome.kind === "released" || outcome.kind === "preserved") {
					await applyReleaseOutcome(sessionId, outcome);
				} else if (
					outcome.kind === "state_changed" ||
					outcome.kind === "nested_repository" ||
					outcome.kind === "confirm_required"
				) {
					await applyReleaseOutcome(sessionId, { kind: "preserved", reason: "state_changed" });
				}
			}
		} catch (error) {
			logLine(
				`worktree_release_failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			try {
				await applyReleaseOutcome(sessionId, {
					kind: "preserved",
					reason: "driver_failed",
				});
			} catch {
				// Best-effort state update.
			}
		}
	}

	function publish(sessionId: string, event: SsePublishedEvent): void {
		if (event.rev !== undefined) {
			touchRuntimeRev(sessionId, event.rev);
		}
		hub.publish(sessionKey(sessionId), event);
		if (event.event === "turn") {
			broadcastSession(sessionId);
		} else if (event.event === "entry" || event.event === "fragment" || event.event === "tool") {
			maybeNotifyAgentState(sessionId);
		}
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
		const turnExecutorGeneration = turn.executorGeneration;
		const sessionHandoffTurnId = session.handoffTurnId;

		function interruptQueuedInTx(
			ctx: EffectContext,
			tx: TxScope,
			entries: SessionEntryRecord[],
			startMinRev: number,
			errorReason: TurnErrorReason,
			code: string,
		): { readonly minNext: number; readonly extraTurns: SessionTurnRecord[] } {
			let minNext = startMinRev;
			const extraTurns: SessionTurnRecord[] = [];
			const queued = listQueuedTurns(tx, sessionId);
			for (const queuedTurn of queued) {
				const queuedNotice = noticePart(
					code,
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
			return { minNext, extraTurns };
		}

		function publishFailureOutcome(
			outcome: SessionWriteResult,
			code: string,
			errorReason: TurnErrorReason,
		): void {
			for (const entry of outcome.entries) {
				publishEntry(sessionId, entry);
			}
			if (outcome.turn !== null) {
				publishTurn(sessionId, outcome.turn);
			}
			for (const extraTurn of outcome.extraTurns ?? []) {
				publishTurn(sessionId, extraTurn);
				runtime.acceptedStatus.delete(extraTurn.id);
				runtime.errorDetail.set(extraTurn.id, errorReason);
				clearTurnRuntime(sessionId, extraTurn.id);
			}
			clearTurnRuntime(sessionId, turnId);
			runtime.acceptedStatus.delete(turnId);
			runtime.errorDetail.set(turnId, code);
			if (code !== "aborted") {
				publishError(sessionId, turnId, code);
			}
		}

		function applyConfirmed(): void {
			const finalEntry = settle.kind === "confirmed" ? settle.finalEntry : undefined;
			if (finalEntry === undefined) {
				applyFailure("provider_failed");
				return;
			}
			const summaryText = handoffSummaryText(finalEntry, redaction);
			const projects = projectEntry(finalEntry);
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				(ctx, tx): SessionWriteResult => {
					let entries = appendProjectedPartsInTx(
						ctx,
						tx,
						sessionId,
						turnId,
						finalEntry.executorEntryId,
						projects,
						0,
						createdAt,
						minRev,
					);
					const finalExists =
						findEntryByExecutorRef(
							tx,
							sessionId,
							`${finalEntry.executorEntryId}:0`,
						) !== null;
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
						const queuedOutcome = interruptQueuedInTx(
							ctx,
							tx,
							entries,
							Math.max(minRev, turnRev),
							"provider_failed",
							"provider_failed",
						);
						expireApprovalsForTurn(tx, turnId, "turn_ended");
						const updated = findTurnById(tx, turnId);
						return {
							turn: updated,
							turnRev,
							entries,
							sessionRev: queuedOutcome.minNext,
							extraTurns: queuedOutcome.extraTurns,
						};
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
					expireApprovalsForTurn(tx, turnId, "turn_ended");
					const updated = findTurnById(tx, turnId);
					return { turn: updated, turnRev, entries, sessionRev: turnRev };
				},
				undefined,
			);
			if (outcome.turn?.status === "interrupted") {
				publishFailureOutcome(outcome, "provider_failed", "provider_failed");
				return;
			}
			for (const entry of outcome.entries) {
				publishEntry(sessionId, entry);
			}
			if (outcome.turn !== null) {
				publishTurn(sessionId, outcome.turn);
			}
			clearTurnRuntime(sessionId, turnId);
			runtime.acceptedStatus.delete(turnId);
			const liveHandoff =
				sessionHandoffTurnId === turnId &&
				turnExecutorGeneration !== null &&
				turnExecutorGeneration === executor.generation();
			if (liveHandoff) {
				void completeHandoff(sessionId, turnId, summaryText).catch((error: unknown) => {
					logLine(
						`handoff_complete_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			} else if (sessionHandoffTurnId === turnId) {
				void withSessionLock(sessionId, async () => {
					await failHandoffLocked(sessionId, turnId, "turn_failed");
				}).catch((error: unknown) => {
					logLine(
						`handoff_fail_after_settle_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
			const writtenPaths = turnWrittenFiles.get(turnId);
			turnWrittenFiles.delete(turnId);
			if (writtenPaths !== undefined && writtenPaths.size > 0) {
				void appendDiffCard(sessionId, turnId, [...writtenPaths]).catch((error: unknown) => {
					logLine(
						`diff_card_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
			void promoteQueued(sessionId).catch((error: unknown) => {
				logLine(
					`promote_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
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
					const queuedOutcome = interruptQueuedInTx(
						ctx,
						tx,
						entries,
						minNext,
						errorReason,
						failure.code,
					);
					expireApprovalsForTurn(tx, turnId, "turn_ended");
					const currentSession = findSessionById(tx, sessionId);
					if (currentSession !== null && currentSession.handoffTurnId === turnId) {
						const handoffFailed = appendSessionEntry(ctx, tx, {
							sessionId,
							turnId: null,
							role: "system",
							kind: "notice",
							partial: false,
							payloadJson: JSON.stringify({
								code: "handoff_failed",
								reason: "turn_failed",
								text: `Handoff falhou (${errorReason}); nada foi criado.`,
							}),
							createdAt,
							minRev: queuedOutcome.minNext,
						});
						entries.push(handoffFailed.entry);
						clearHandoffMarker(ctx, tx, sessionId, turnId);
					}
					return {
						turn: updated,
						turnRev,
						entries,
						sessionRev: queuedOutcome.minNext,
						extraTurns: queuedOutcome.extraTurns,
					};
				},
				undefined,
			);
			publishFailureOutcome(outcome, failure.code, errorReason);
		}

		if (settle.kind === "confirmed") {
			if (settle.finalEntry === undefined || settle.finalEntry.parts.length === 0) {
				applyFailure("provider_failed");
				return;
			}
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
			if (session.handoffTurnId !== args.turnId) {
				ensureSessionDefaultGrant(args.sessionId);
			}
			let executorRef = session.executorRef;
			if (executorRef === null) {
				const opened = await executor.openConversation({
					sessionId: args.sessionId,
					cwd: session.cwd,
					modelRef: turn.modelRef,
					thinkingLevel: turn.thinkingLevel,
					tools: toolDescriptorsForProject(session.projectId),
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
				dto: buildSessionDtoInTx(
					tx,
					session,
					headSeq,
					activeTurnId,
					runtimes.get(sessionId)?.lastActivityAt ?? null,
				),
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
					const json = JSON.stringify(redaction.redactValue(header));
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
						const entryJson = JSON.stringify(redaction.redactValue(toEntryDto(entry)));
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
							replay: true,
						});
					}
					phase = 1;
				}
				const frame = frames.shift();
				return frame ?? null;
			},
		};
	}

	function createSession(
		input: CreateSessionRequest,
	): SessionDto | Promise<SessionDto> {
		if (input.modelRef !== undefined && !SESSION_MODEL_REF_PATTERN.test(input.modelRef)) {
			throw new AppError("invalid_request", "The request body is invalid.", 400, {
				issues: [{ path: "modelRef", message: "modelRef is malformed." }],
			});
		}
		if (input.worktree === "isolated") {
			if (input.projectId === undefined) {
				throw new AppError(
					"worktree_requires_project",
					"An isolated session requires a project.",
					422,
				);
			}
			if (input.cwd !== undefined) {
				throw new AppError("invalid_request", "An isolated session refuses cwd.", 400);
			}
			if (shutdownRequested() || deps.isStopping?.() === true) {
				throw new AppError("daemon_stopping", "The daemon is stopping.", 503);
			}
			const project = unitOfWork(store, (tx) =>
				projectRepository.findById(tx, input.projectId ?? ""),
			);
			if (project === null) {
				throw new AppError("project_not_found", "The project was not found.", 404);
			}
			if (project.status !== "active") {
				throw new AppError("project_not_active", "The project is not active.", 409);
			}
			return createIsolatedSession(input, project);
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
			worktreeProvider: null,
			worktreePath: null,
			worktreeLabel: null,
			worktreeLeaseId: null,
			worktreeLeaseHolder: null,
			worktreeRootIdentity: null,
			worktreeGitDir: null,
			worktreeCommonDir: null,
			worktreeBaseSha: null,
			worktreeIgnoredManifest: null,
			worktreeState: null,
			worktreeReason: null,
			handoffTurnId: null,
			handoffRequestId: null,
			handoffRequestedAt: null,
			settledAt: null,
		};
		authority.run(
			"session.create",
			{ origin: "operator", projectId, sessionId: record.id },
			(ctx, tx) => {
				insertSession(ctx, tx, record);
				return record;
			},
			undefined,
		);
		broadcastSession(record.id);
		const dto = sessionDtoById(record.id);
		if (dto === null) {
			throw sessionNotFound();
		}
		return dto;
	}

	async function createIsolatedSession(
		input: CreateSessionRequest,
		project: { readonly id: string; readonly rootPath: string; readonly defaultBranch: string },
	): Promise<SessionDto> {
		const sessionId = newPrefixedId("ses");
		const createdAt = isoNow(now);
		const lease = await acquireLeaseForSession(project, sessionId);
		const record: SessionRecord = {
			id: sessionId,
			projectId: project.id,
			cwd: lease.path,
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
			worktreeProvider: lease.provider,
			worktreePath: lease.path,
			worktreeLabel: lease.label,
			worktreeLeaseId: lease.leaseId,
			worktreeLeaseHolder: lease.leaseHolder,
			worktreeRootIdentity: lease.rootIdentity,
			worktreeGitDir: lease.gitDir,
			worktreeCommonDir: lease.commonDir,
			worktreeBaseSha: lease.baseSha,
			worktreeIgnoredManifest: serializeIgnoredManifest(lease.ignoredManifest),
			worktreeState: "leased",
			worktreeReason: null,
			handoffTurnId: null,
			handoffRequestId: null,
			handoffRequestedAt: null,
			settledAt: null,
		};
		let conflicts: { lostSessionIds: readonly string[]; releasedSessionIds: readonly string[] } = {
			lostSessionIds: [],
			releasedSessionIds: [],
		};
		try {
			conflicts = authority.run(
				"session.create",
				{ origin: "operator", projectId: project.id, sessionId: record.id },
				(ctx, tx) => {
					const resolved = resolveConflictingWorktrees(ctx, tx, lease, createdAt);
					insertSession(ctx, tx, record);
					return resolved;
				},
				undefined,
			);
		} catch (error) {
			await releaseLeaseAfterInsertFailure(lease, project.id, sessionId);
			throw error;
		}
		for (const id of conflicts.lostSessionIds) {
			const lost = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (lost !== null && lost.executorRef !== null) {
				void executor.abort(lost.executorRef).catch(() => {
					// The executor may already be gone.
				});
			}
			broadcastSession(id);
		}
		for (const id of conflicts.releasedSessionIds) {
			broadcastSession(id);
		}
		const sensitiveInherited = ignoredManifestSensitivePaths(lease.ignoredManifest);
		if (sensitiveInherited.length > 0) {
			appendWorktreeNotice(
				sessionId,
				"inherited_ignored_files",
				`Inherited ignored files: ${sensitiveInherited.join(", ")}`,
			);
		}
		broadcastSession(sessionId);
		const dto = sessionDtoById(sessionId);
		if (dto === null) {
			throw sessionNotFound();
		}
		return dto;
	}

	function listSessions(): readonly SessionDto[] {
		return unitOfWork(store, (tx) => {
			const rows = listSessionRecords(tx);
			return rows.map((session) => {
				const headSeq = maxEntrySeq(tx, session.id);
				const active = findActiveTurn(tx, session.id);
				return buildSessionDtoInTx(
					tx,
					session,
					headSeq,
					active?.id ?? null,
					runtimes.get(session.id)?.lastActivityAt ?? null,
				);
			});
		});
	}

	function updateSessionService(id: string, input: UpdateSessionRequest): SessionDto {
		const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
		if (existing === null) {
			throw sessionNotFound();
		}
		const fields = Object.entries(input).filter(([, value]) => value !== undefined);
		if (fields.length === 0) {
			throw new AppError("invalid_request", "At least one field is required.", 400);
		}
		const onlySettled = fields.length === 1 && input.settled !== undefined;
		const hasNonSettled = fields.some(([key]) => key !== "settled");
		if (existing.status === "closed" && hasNonSettled) {
			throw new AppError("session_closed", "The session is closed.", 409);
		}
		if (input.permissionMode === "auto" && existing.projectId === null) {
			throw new AppError(
				"auto_mode_unavailable",
				"Auto edit mode requires a project session.",
				422,
			);
		}
		const onlyPermissionMode =
			input.title === undefined &&
			input.modelRef === undefined &&
			input.thinkingLevel === undefined &&
			input.settled === undefined &&
			input.permissionMode !== undefined;
		if (onlyPermissionMode && input.permissionMode === existing.permissionMode) {
			const dto = sessionDtoById(id);
			if (dto === null) {
				throw sessionNotFound();
			}
			return dto;
		}
		const createdAt = isoNow(now);
		const runtime = runtimeFor(id);
		const updated = authority.run(
			"session.update",
			{ origin: "operator", projectId: existing.projectId, sessionId: id },
			(ctx, tx) => {
				const current = findSessionById(tx, id);
				if (current === null) {
					throw sessionNotFound();
				}
				if (current.status === "closed" && hasNonSettled) {
					throw new AppError("session_closed", "The session is closed.", 409);
				}
				if (input.title !== undefined) {
					updateSession(ctx, tx, id, { title: redaction.redact(input.title) });
				}
				if (input.modelRef !== undefined) {
					updateSession(ctx, tx, id, { modelRef: input.modelRef });
				}
				if (input.thinkingLevel !== undefined) {
					updateSession(ctx, tx, id, { thinkingLevel: input.thinkingLevel });
				}
				if (input.permissionMode === "auto" && current.permissionMode !== "auto") {
					if (current.projectId === null) {
						throw new AppError(
							"auto_mode_unavailable",
							"Auto edit mode requires a project session.",
							422,
						);
					}
					updateSession(ctx, tx, id, { permissionMode: "auto" });
					if (authority.findSessionAutoGrant(tx, id, "edit") === null) {
						authority.mintSessionGrant(tx, {
							projectId: current.projectId,
							sessionId: id,
							capability: "edit",
							scope: "session",
							provenance: "auto_mode",
						});
					}
				} else if (input.permissionMode === "ask" && current.permissionMode !== "ask") {
					updateSession(ctx, tx, id, { permissionMode: "ask" });
					authority.revokeSessionAutoGrants(tx, id);
				}
				if (input.settled !== undefined) {
					updateSession(ctx, tx, id, {
						settledAt: input.settled ? createdAt : null,
					});
				}
				if (onlySettled) {
					bumpSessionRevQuiet(ctx, tx, id, runtime.transientRev);
				} else {
					bumpSessionRev(ctx, tx, id, createdAt, runtime.transientRev);
				}
				const result = findSessionById(tx, id);
				if (result === null) {
					throw sessionNotFound();
				}
				return result;
			},
			undefined,
		);
		if (!onlySettled) {
			touchRuntimeRev(id, updated.rev);
		}
		broadcastSession(id);
		const dto = sessionDtoById(id);
		if (dto === null) {
			throw sessionNotFound();
		}
		return dto;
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
							const currentSession = findSessionById(tx, sessionId);
							if (currentSession !== null && currentSession.handoffTurnId === next.id) {
								const handoffNotice = appendSessionEntry(ctx, tx, {
									sessionId,
									turnId: null,
									role: "system",
									kind: "notice",
									partial: false,
									payloadJson: JSON.stringify({
										code: "handoff_failed",
										reason: "turn_failed",
										text: "Handoff falhou antes de iniciar; nada foi criado.",
									}),
									createdAt,
									minRev: rev,
								});
								entries.push(handoffNotice.entry);
								clearHandoffMarker(ctx, tx, sessionId, next.id);
							}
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
		let promoteAfter = false;
		const result = await withSessionLock(id, async () => {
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
			if (existing.handoffTurnId !== null) {
				throw new AppError(
					"handoff_in_progress",
					"A handoff is in progress for this session.",
					409,
				);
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
						(ctx, tx) => {
							updateSession(ctx, tx, id, { settledAt: null });
							return appendSessionEntry(ctx, tx, {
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
							}).entry;
						},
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
				promoteAfter = activeNow === null && queuedNow.length > 0;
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
						updateSession(ctx, tx, id, { settledAt: null });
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
					updateSession(ctx, tx, id, { settledAt: null });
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
		if (promoteAfter) {
			void promoteQueued(id).catch((error: unknown) => {
				logLine(
					`promote_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
		}
		return result;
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
					const abortSessionRow = findSessionById(tx, id);
					if (abortSessionRow !== null && abortSessionRow.handoffTurnId !== null) {
						const handoffFailed = appendSessionEntry(ctx, tx, {
							sessionId: id,
							turnId: null,
							role: "system",
							kind: "notice",
							partial: false,
							payloadJson: JSON.stringify({
								code: "handoff_failed",
								reason: "turn_failed",
								text: "Handoff falhou (turn_failed); nada foi criado.",
							}),
							createdAt,
							minRev,
						});
						entries.push(handoffFailed.entry);
						minRev = Math.max(minRev, handoffFailed.sessionRev);
						clearHandoffMarker(ctx, tx, id, abortSessionRow.handoffTurnId);
					}
					expireApprovalsForSession(tx, id, "session_aborted");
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
			abortToolCallsForSession(id);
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
					expireApprovalsForTurn(tx, turn.id, "daemon_restart");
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
							expireApprovalsForTurn(tx, turn.id, "turn_ended");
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
		stopSilentTimer();
		if (auditSweepTimer !== null) {
			clearInterval(auditSweepTimer);
			auditSweepTimer = null;
		}
	}

	function closeStreams(): void {
		stopSilentTimer();
		hub.closeAll();
	}


	function listModels(): readonly ModelInfo[] {
		return executor.listModels().map((model) => ({
			ref: model.ref,
			name: model.name,
			provider: model.provider,
			contextWindow: model.contextWindow,
			reasoning: model.reasoning,
			thinkingLevels: model.thinkingLevels.filter(
				(level): level is "low" | "medium" | "high" => level !== "off",
			),
			available: model.available,
		}));
	}

	async function resolveSessionToolRoot(
		session: SessionRecord,
	): Promise<{ readonly path: string; readonly kind: "worktree" | "project" | "cwd" }> {
		if (session.worktreeProvider !== null) {
			try {
				await preflightSessionRoot(session);
			} catch (error) {
				if (error instanceof AppError) {
					if (error.code === "worktree_lost") throw error;
					if (
						error.code === "worktree_unavailable" ||
						error.code === "project_root_changed" ||
						error.code === "root_unavailable"
					) {
						throw new AppError(
							"root_unavailable",
							"The session root is unavailable.",
							409,
						);
					}
				}
				throw error;
			}
			return { path: session.worktreePath ?? "", kind: "worktree" };
		}
		if (session.projectId !== null) {
			const project = unitOfWork(store, (tx) =>
				projectRepository.findById(tx, session.projectId ?? ""),
			);
			if (project === null) {
				throw new AppError("root_unavailable", "The session root is unavailable.", 409);
			}
			return { path: project.rootPath, kind: "project" };
		}
		return { path: session.cwd, kind: "cwd" };
	}

	async function runYourself(
		id: string,
		input: RunYourselfRequest,
	): Promise<{ readonly operationId: string; readonly command: string; readonly root: string }> {
		authority.ageReserved(60 * 60 * 1000);
		const session = unitOfWork(store, (tx) => findSessionById(tx, id));
		if (session === null) throw sessionNotFound();
		if (session.status !== "open") {
			throw new AppError("session_closed", "The session is closed.", 409);
		}
		const entry = unitOfWork(store, (tx) => findEntryBySeq(tx, id, input.seq));
		if (entry === null || entry.kind !== "run_yourself") {
			throw new AppError("entry_not_found", "The run-yourself entry was not found.", 404);
		}
		let payload: unknown = null;
		try {
			payload = JSON.parse(entry.payloadJson) as unknown;
		} catch {
			payload = null;
		}
		const command =
			payload !== null &&
			typeof payload === "object" &&
			typeof (payload as { readonly command?: unknown }).command === "string"
				? (payload as { readonly command: string }).command
				: null;
		if (command === null) {
			throw new AppError("entry_not_found", "The run-yourself entry was not found.", 404);
		}
		const root = await resolveSessionToolRoot(session);
		const sha = sha256Hex(command);
		if (sha !== input.commandSha256 || root.path !== input.root) {
			throw new AppError(
				"run_yourself_digest_mismatch",
				"The confirmed command or root differs from the recorded card.",
				409,
			);
		}
		const target = `run_yourself:${id}:${input.seq}:${sha}`;
		const reserved = authority.reserveExternal(
			"owner.run_yourself",
			{
				origin: "operator",
				sessionId: id,
				target,
				seq: input.seq,
				commandSha256: sha,
				root: root.path,
			},
			JSON.stringify({ root: root.path }),
		);
		return { operationId: reserved.operationId, command, root: root.path };
	}

	async function runYourselfResult(
		id: string,
		operationId: string,
		input: RunYourselfResultRequest,
	): Promise<{ readonly outcome: "completed" | "failed" }> {
		authority.ageReserved(60 * 60 * 1000);
		const row = authority.findEffect(operationId);
		if (row === null || row.action !== "owner.run_yourself") {
			throw new AppError("operation_not_found", "The operation was not found.", 404);
		}
		const parts = row.target.split(":");
		if (parts[0] !== "run_yourself" || parts[1] !== id || parts.length < 4) {
			throw new AppError("operation_not_found", "The operation was not found.", 404);
		}
		if (row.outcome !== "reserved") {
			throw new AppError("operation_settled", "The operation was already settled.", 409);
		}
		let root = "";
		try {
			const parsed = JSON.parse(row.reason ?? "{}") as { readonly root?: unknown };
			if (typeof parsed.root === "string") root = parsed.root;
		} catch {
			root = "";
		}
		const commandSha256 = parts[3] ?? "";
		const outcome: "completed" | "failed" = input.exitCode === 0 ? "completed" : "failed";
		const finishedAt = isoNow(now);
		const reason = JSON.stringify({
			root,
			commandSha256,
			startedAt: row.createdAt,
			finishedAt,
			exitCode: input.exitCode,
		});
		const changed = authority.settleReserved(operationId, outcome, reason, finishedAt);
		if (changed === 0) {
			throw new AppError("operation_settled", "The operation was already settled.", 409);
		}
		return { outcome };
	}

	async function failHandoffLocked(
		sessionId: string,
		turnId: string,
		reason: string,
	): Promise<void> {
		const createdAt = isoNow(now);
		const entry = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx): SessionEntryRecord | null => {
				const current = findSessionById(tx, sessionId);
				if (current === null || current.handoffTurnId !== turnId) return null;
				const appended = appendSessionEntry(ctx, tx, {
					sessionId,
					turnId: null,
					role: "system",
					kind: "notice",
					partial: false,
					payloadJson: JSON.stringify({
						code: "handoff_failed",
						reason,
						text: `Handoff falhou (${reason}); nada foi criado.`,
					}),
					createdAt,
					minRev: runtimeFor(sessionId).transientRev,
				});
				clearHandoffMarker(ctx, tx, sessionId, turnId);
				return appended.entry;
			},
			undefined,
		);
		if (entry === null) return;
		touchRuntimeRev(sessionId, entry.rev);
		publishEntry(sessionId, entry);
		broadcastSession(sessionId);
	}

	async function completeHandoff(
		sessionId: string,
		turnId: string,
		summary: string,
	): Promise<void> {
		await withSessionLock(sessionId, async () => {
			const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
			if (
				session === null ||
				session.status !== "open" ||
				session.handoffTurnId !== turnId
			) {
				return;
			}
			await waitForSessionShells(sessionId, 5000);
			if ((sessionShellWork.get(sessionId)?.size ?? 0) > 0) {
				await failHandoffLocked(sessionId, turnId, "shell_running");
				return;
			}
			const createdAt = isoNow(now);
			const newSessionId = newPrefixedId("ses");
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				(
					ctx,
					tx,
				):
					| { readonly kind: "state_changed" }
					| {
							readonly kind: "created";
							readonly newEntry: SessionEntryRecord;
							readonly sourceEntry: SessionEntryRecord;
					  } => {
					const current = findSessionById(tx, sessionId);
					if (
						current === null ||
						current.status !== "open" ||
						current.handoffTurnId !== turnId
					) {
						return { kind: "state_changed" };
					}
					if (
						findActiveTurn(tx, sessionId) !== null ||
						listQueuedTurns(tx, sessionId).length > 0
					) {
						return { kind: "state_changed" };
					}
					const isolated = current.worktreeProvider !== null;
					if (
						isolated &&
						(current.worktreeState !== "leased" || current.worktreeLeaseId === null)
					) {
						return { kind: "state_changed" };
					}
					const changes = closeSessionForHandoff(ctx, tx, {
						sessionId,
						turnId,
						createdAt,
						leaseId: isolated ? current.worktreeLeaseId : null,
					});
					if (changes !== 1) {
						return { kind: "state_changed" };
					}
					expireApprovalsForSession(tx, sessionId, "session_closed");
					authority.endSessionIn(tx, sessionId);
					const newRecord: SessionRecord = {
						id: newSessionId,
						projectId: current.projectId,
						cwd: current.cwd,
						title: "",
						modelRef: current.modelRef,
						thinkingLevel: current.thinkingLevel,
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
						worktreeProvider: current.worktreeProvider,
						worktreePath: current.worktreePath,
						worktreeLabel: current.worktreeLabel,
						worktreeLeaseId: current.worktreeLeaseId,
						worktreeLeaseHolder: current.worktreeLeaseHolder,
						worktreeRootIdentity: current.worktreeRootIdentity,
						worktreeGitDir: current.worktreeGitDir,
						worktreeCommonDir: current.worktreeCommonDir,
						worktreeBaseSha: current.worktreeBaseSha,
						worktreeIgnoredManifest: current.worktreeIgnoredManifest,
						worktreeState: current.worktreeProvider !== null ? "leased" : null,
						worktreeReason: null,
						handoffTurnId: null,
						handoffRequestId: null,
						handoffRequestedAt: null,
						settledAt: null,
					};
					insertSession(ctx, tx, newRecord);
					const summaryText = summary.slice(0, 8000);
					const newEntry = appendSessionEntry(ctx, tx, {
						sessionId: newSessionId,
						turnId: null,
						role: "system",
						kind: "notice",
						partial: false,
						payloadJson: JSON.stringify({
							code: "handoff_summary",
							text: summaryText,
							fromSessionId: sessionId,
							summary: summaryText,
						}),
						createdAt,
						minRev: 0,
					}).entry;
					const sourceEntry = appendSessionEntry(ctx, tx, {
						sessionId,
						turnId: null,
						role: "system",
						kind: "notice",
						partial: false,
						payloadJson: JSON.stringify({
							code: "handoff_to",
							text: `→ sessão ${newSessionId}`,
							sessionId: newSessionId,
							requestId: current.handoffRequestId ?? "",
						}),
						createdAt,
						minRev: runtimeFor(sessionId).transientRev,
					}).entry;
					return { kind: "created", newEntry, sourceEntry };
				},
				undefined,
			);
			if (outcome.kind !== "created") {
				await failHandoffLocked(sessionId, turnId, "state_changed");
				return;
			}
			touchRuntimeRev(newSessionId, outcome.newEntry.rev);
			publishEntry(newSessionId, outcome.newEntry);
			touchRuntimeRev(sessionId, outcome.sourceEntry.rev);
			publishEntry(sessionId, outcome.sourceEntry);
			broadcastSession(newSessionId);
			broadcastSession(sessionId);
		});
	}

	async function handoffSession(
		id: string,
		input: HandoffRequest,
	): Promise<{ readonly turnId: string }> {
		return withSessionLock(id, async () => {
			const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) throw sessionNotFound();
			if (existing.handoffRequestId === input.requestId) {
				if (existing.handoffTurnId !== null) {
					return { turnId: existing.handoffTurnId };
				}
				const replay = unitOfWork(store, (tx) =>
					findEntryByRequestId(tx, id, input.requestId),
				);
				if (replay !== null && replay.turnId !== null) {
					return { turnId: replay.turnId };
				}
			}
			if (existing.status === "closed") {
				throw new AppError("session_closed", "The session is closed.", 409);
			}
			if (existing.handoffTurnId !== null) {
				throw new AppError(
					"handoff_in_progress",
					"A handoff is in progress for this session.",
					409,
				);
			}
			if (
				existing.worktreeProvider !== null &&
				(existing.worktreeState !== "leased" || existing.status !== "open")
			) {
				throw new AppError(
					"worktree_unavailable",
					"The session worktree is not available.",
					409,
				);
			}
			const activeNow = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			const queuedNow = unitOfWork(store, (tx) => listQueuedTurns(tx, id));
			const pendingApprovals = unitOfWork(store, (tx) =>
				listPendingApprovalsBySource(tx, "session", id),
			);
			if (activeNow !== null || queuedNow.length > 0 || pendingApprovals.length > 0) {
				throw new AppError("turn_active", "The session has active work.", 409);
			}
			await awaitExecutorReady();
			const createdAt = isoNow(now);
			const turnId = newPrefixedId("trn");
			const execKey = newPrefixedId("exe");
			const runtime = runtimeFor(id);
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId: id },
				(
					ctx,
					tx,
				):
					| { readonly replayTurnId: string }
					| {
							readonly replayTurnId: null;
							readonly entry: SessionEntryRecord;
							readonly turn: SessionTurnRecord;
							readonly turnRev: number;
					  } => {
					const current = findSessionById(tx, id);
					if (current === null) throw sessionNotFound();
					if (current.status !== "open") {
						throw new AppError("session_closed", "The session is closed.", 409);
					}
					if (current.handoffRequestId === input.requestId) {
						if (current.handoffTurnId !== null) {
							return { replayTurnId: current.handoffTurnId };
						}
						const replay = findEntryByRequestId(tx, id, input.requestId);
						if (replay !== null && replay.turnId !== null) {
							return { replayTurnId: replay.turnId };
						}
					}
					if (current.handoffTurnId !== null) {
						throw new AppError(
							"handoff_in_progress",
							"A handoff is in progress for this session.",
							409,
						);
					}
					if (current.worktreeProvider !== null && current.worktreeState !== "leased") {
						throw new AppError(
							"worktree_unavailable",
							"The session worktree is not available.",
							409,
						);
					}
					if (
						findActiveTurn(tx, id) !== null ||
						listQueuedTurns(tx, id).length > 0 ||
						listPendingApprovalsBySource(tx, "session", id).length > 0
					) {
						throw new AppError("turn_active", "The session has active work.", 409);
					}
					const existingEntry = findEntryByRequestId(tx, id, input.requestId);
					if (existingEntry !== null) {
						throw new AppError(
							"request_id_conflict",
							"The requestId was already used with a different request.",
							409,
						);
					}
					const changes = claimHandoffMarker(ctx, tx, {
						sessionId: id,
						turnId,
						requestId: input.requestId,
						requestedAt: createdAt,
					});
					if (changes !== 1) {
						throw new AppError(
							"handoff_in_progress",
							"A handoff is in progress for this session.",
							409,
						);
					}
					insertTurn(ctx, tx, {
						id: turnId,
						sessionId: id,
						status: "queued",
						modelRef: current.modelRef,
						thinkingLevel: current.thinkingLevel,
						providerCalls: 0,
						errorReason: null,
						executorGeneration: null,
						executorRef: current.executorRef,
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
						payloadJson: JSON.stringify({ text: HANDOFF_PROMPT }),
						execKey,
						requestId: input.requestId,
						createdAt,
						minRev: runtime.transientRev,
					});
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
					return { replayTurnId: null, entry: appended.entry, turn, turnRev };
				},
				undefined,
			);
			if (outcome.replayTurnId !== null) {
				return { turnId: outcome.replayTurnId };
			}
			turnSessions.set(turnId, id);
			runtime.acceptedStatus.set(turnId, "queued");
			touchRuntimeRev(id, outcome.turnRev);
			publishEntry(id, outcome.entry);
			publishTurn(id, outcome.turn);
			void promoteQueued(id).catch((error: unknown) => {
				logLine(
					`promote_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
			return { turnId };
		});
	}

	async function closeSession(id: string): Promise<SessionDto> {
		return withSessionLock(id, async () => {
			const existing = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (existing === null) {
				throw sessionNotFound();
			}
			if (existing.status === "closed") {
				const dto = sessionDtoById(id);
				if (dto === null) {
					throw sessionNotFound();
				}
				return dto;
			}
			let active = unitOfWork(store, (tx) => findActiveTurn(tx, id));
			if (active?.status === "recovering") {
				await awaitExecutorReady();
				const refreshed = unitOfWork(store, (tx) => findSessionById(tx, id));
				if (refreshed === null) {
					throw sessionNotFound();
				}
				if (refreshed.status === "closed") {
					const dto = sessionDtoById(id);
					if (dto === null) {
						throw sessionNotFound();
					}
					return dto;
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
					if (existing.handoffTurnId !== null) {
						const handoffNotice = appendProjectedPartsInTx(
							ctx,
							tx,
							id,
							existing.handoffTurnId,
							`close-handoff:${existing.handoffTurnId}`,
							[
								{
									role: "system",
									kind: "notice",
									partial: false,
									payloadJson: JSON.stringify({
										code: "handoff_failed",
										reason: "closed",
										text: "Handoff cancelado: a sessão foi fechada.",
									}),
								},
							],
							0,
							createdAt,
							minRev,
						);
						entries.push(...handoffNotice);
						minRev = Math.max(
							minRev,
							handoffNotice[handoffNotice.length - 1]?.rev ?? minRev,
						);
					}
					expireApprovalsForSession(tx, id, "session_closed");
					authority.endSessionIn(tx, id);
					const finalRev = bumpSessionRev(ctx, tx, id, createdAt, minRev);
					minRev = Math.max(minRev, finalRev);
					const startsRelease =
						existing.worktreeProvider !== null && existing.worktreeState === "leased";
					updateSession(ctx, tx, id, {
						status: "closed",
						closedAt: createdAt,
						...(existing.handoffTurnId === null
							? {}
							: {
								handoffTurnId: null,
								handoffRequestId: null,
								handoffRequestedAt: null,
							}),
						...(startsRelease
							? { worktreeState: "releasing" as const, worktreeReason: null }
							: {}),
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
			abortToolCallsForSession(id);
			if (hadActive && existing.executorRef !== null) {
				void executor.abort(existing.executorRef).catch((error: unknown) => {
					logLine(
						`executor_abort_failed: ${error instanceof Error ? error.message : String(error)}`,
					);
				});
			}
			const shouldRelease =
				existing.worktreeProvider !== null && existing.worktreeState === "leased";
			if (shouldRelease) {
				await waitForSessionShells(id);
			}
			broadcastSession(id);
			const dto = sessionDtoById(id);
			if (dto === null) {
				throw sessionNotFound();
			}
			if (shouldRelease) {
				void releaseWorktreeInBackground(id);
			}
			return dto;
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
			let childLease: WorktreeLease | null = null;
			if (parent.worktreeProvider !== null) {
				if (parent.projectId === null) {
					throw new AppError(
						"worktree_acquire_failed",
						"The isolated session has no project.",
						502,
						{ detail: "driver_failed", diagnostic: "missing_project" },
					);
				}
				const project = unitOfWork(store, (tx) =>
					projectRepository.findById(tx, parent.projectId ?? ""),
				);
				if (project === null) {
					throw new AppError(
						"worktree_acquire_failed",
						"The project was not found.",
						502,
						{ detail: "driver_failed", diagnostic: "project_not_found" },
					);
				}
				childLease = await acquireLeaseForSession(project, childId);
			}
			const parentEntries = snapshot.entries.filter((entry) => entry.seq <= atSeq);
			const copiedTurnIds = [
				...new Set(
					parentEntries
						.map((entry) => entry.turnId)
						.filter((turnId): turnId is string => turnId !== null),
				),
			];
			let child: SessionRecord;
			try {
				child = authority.run(
				"session.fork",
				{ origin: "operator", projectId: parent.projectId, sessionId: childId },
				(ctx, tx): SessionRecord => {
					const record: SessionRecord = {
						id: childId,
						projectId: parent.projectId,
						cwd: childLease === null ? parent.cwd : childLease.path,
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
						worktreeProvider: childLease?.provider ?? null,
						worktreePath: childLease?.path ?? null,
						worktreeLabel: childLease?.label ?? null,
						worktreeLeaseId: childLease?.leaseId ?? null,
						worktreeLeaseHolder: childLease?.leaseHolder ?? null,
						worktreeRootIdentity: childLease?.rootIdentity ?? null,
						worktreeGitDir: childLease?.gitDir ?? null,
						worktreeCommonDir: childLease?.commonDir ?? null,
						worktreeBaseSha: childLease?.baseSha ?? null,
						worktreeIgnoredManifest:
							childLease === null
								? null
								: serializeIgnoredManifest(childLease.ignoredManifest),
						worktreeState: childLease === null ? null : "leased",
						worktreeReason: null,
						handoffTurnId: null,
						handoffRequestId: null,
						handoffRequestedAt: null,
						settledAt: null,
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
			} catch (error) {
				if (childLease !== null) {
					await releaseLeaseAfterInsertFailure(
						childLease,
						parent.projectId ?? "",
						childId,
					);
				}
				throw error;
			}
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
						tools: toolDescriptorsForProject(child.projectId),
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
			if (executorRef !== null) {
				ensureSessionDefaultGrant(childId);
			}
			if (childLease !== null) {
				appendWorktreeNotice(
					childId,
					"fork_fresh_worktree",
					"A sessão derivada roda em uma worktree nova e limpa; alterações não commitadas da original não foram copiadas.",
				);
				const sensitiveInherited = ignoredManifestSensitivePaths(childLease.ignoredManifest);
				if (sensitiveInherited.length > 0) {
					appendWorktreeNotice(
						childId,
						"inherited_ignored_files",
						`Inherited ignored files: ${sensitiveInherited.join(", ")}`,
					);
				}
			}
			void finalChild;
			broadcastSession(childId);
			const dto = sessionDtoById(childId);
			if (dto === null) {
				throw sessionNotFound();
			}
			return dto;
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
						tools: toolDescriptorsForProject(child.projectId),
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
			if (executorRef !== null) {
				ensureSessionDefaultGrant(child.id);
			}
		}
	}

	function publishApprovalResolvedEvent(record: ApprovalRecord): void {
		hub.publish("approvals", {
			event: "approval_resolved",
			data: approvalToDto(record),
			rev: record.rev,
		});
		if (record.sourceType === "session") {
			broadcastSession(record.sourceId);
		}
	}

	function publishApprovalCreatedEvent(record: ApprovalRecord): void {
		hub.publish("approvals", {
			event: "approval_created",
			data: approvalToDto(record),
			rev: record.rev,
		});
		if (record.sourceType === "session") {
			broadcastSession(record.sourceId);
		}
	}

	function expireApprovalInTx(
		tx: TxScope,
		approval: ApprovalRecord,
		reason: string,
	): void {
		if (approval.status === "pending") {
			const updated = authority.run(
				"approval.expire",
				{
					origin: "system",
					approvalId: approval.id,
					sessionId: approval.sourceType === "session" ? approval.sourceId : null,
				},
				(ctx, atx): ApprovalRecord | null => {
					const current = findApprovalById(atx, approval.id);
					if (current === null || current.status !== "pending") {
						return null;
					}
					const rev = nextApprovalRev(atx);
					resolveApprovalConditional(ctx, atx, approval.id, {
						status: "expired",
						resolutionAction: null,
						resolutionNote: reason,
						rev,
						resolvedAt: isoNow(now),
					});
					return findApprovalById(atx, approval.id);
				},
				tx,
			);
			if (updated !== null) {
				tx.afterCommit(() => {
					publishApprovalResolvedEvent(updated);
				});
			}
		}
		if (approval.resolutionGrantId !== null) {
			const grantId = approval.resolutionGrantId;
			const grant = authority.grants.findById(tx, grantId);
			if (grant !== null && (grant.scope === "once" || grant.boundApprovalId !== null)) {
				authority.run(
					"grant.revoke.system",
					{ origin: "system", grantId },
					(ctx, gtx) => {
						authority.grants.revokeLive(ctx, gtx, grantId, isoNow(now));
					},
					tx,
				);
			}
		}
	}

	function expireApprovalsForTurn(
		tx: TxScope,
		_turnId: string,
		reason: string,
	): void {
		for (const approval of listApprovalsByTurn(tx, _turnId)) {
			expireApprovalInTx(tx, approval, reason);
		}
	}

	function expireApprovalsForSession(
		tx: TxScope,
		sessionId: string,
		reason: string,
	): void {
		for (const approval of listApprovalsBySource(tx, "session", sessionId)) {
			expireApprovalInTx(tx, approval, reason);
		}
	}

	function ensureSessionDefaultGrant(sessionId: string): void {
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (session === null || session.projectId === null) {
			return;
		}
		const projectId = session.projectId;
		unitOfWork(store, (tx) => {
			const current = findSessionById(tx, sessionId);
			if (current === null || current.status !== "open" || current.projectId === null) {
				return;
			}
			if (authority.hasSessionDefaultReadGrant(tx, sessionId, projectId)) {
				return;
			}
			authority.mintSessionGrant(tx, {
				projectId,
				sessionId,
				capability: "read",
				scope: "session",
				provenance: "session_default",
			});
		});
	}

	async function deliverApproval(
		approval: ApprovalRecord,
		decision: ApprovalDecision,
	): Promise<"delivered" | "failed"> {
		if (shutdownRequested() || approval.sourceTurnId === null) {
			return "failed";
		}
		if (approval.sourceType !== "session") {
			return "failed";
		}
		const session = unitOfWork(store, (tx) => findSessionById(tx, approval.sourceId));
		const turn = unitOfWork(store, (tx) => findTurnById(tx, approval.sourceTurnId ?? ""));
		if (
			session === null ||
			turn === null ||
			turn.status !== "running" ||
			approval.executorGeneration === null ||
			approval.executorGeneration !== executor.generation()
		) {
			return "failed";
		}
		const payload =
			decision.action === "approve"
				? {
						allow: true,
						...(decision.note === undefined ? {} : { note: decision.note }),
					}
				: decision.action === "deny"
					? {
							allow: false,
							note:
								decision.note === undefined || decision.note === ""
									? "Denied by operator"
									: `Denied by operator: ${decision.note}`,
						}
					: {
							allow: false,
							note: `Operator replied: ${decision.note ?? ""}`,
						};
		const result = await executor.resolveToolGate(
			{
				generation: approval.executorGeneration,
				conversationRef: approval.executorConversationRef ?? "",
				taskRef: approval.executorTaskRef ?? "",
				gateKey: approval.gateKey ?? approval.id,
			},
			payload,
		);
		return result === "delivered" || result === "duplicate" ? "delivered" : "failed";
	}

	function abortExecutorForTurn(sessionId: string, turnId: string, generation: string | null): void {
		if (generation === null || generation !== executor.generation()) {
			return;
		}
		const active = unitOfWork(store, (tx) => findActiveTurn(tx, sessionId));
		if (active !== null && active.id !== turnId) {
			return;
		}
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (session === null || session.executorRef === null) {
			return;
		}
		void executor.abort(session.executorRef).catch((error: unknown) => {
			logLine(`executor_abort_failed: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	function markApprovalDeliveryFailed(
		approval: ApprovalRecord,
		outerTx?: TxScope,
	): void {
		if (approval.sourceType !== "session" || approval.sourceTurnId === null) {
			return;
		}
		const sessionId = approval.sourceId;
		const turnId = approval.sourceTurnId;
		const generation = approval.executorGeneration;
		const createdAt = isoNow(now);
		const apply = (
			ctx: EffectContext,
			tx: TxScope,
		): {
			readonly entries: readonly SessionEntryRecord[];
			readonly turns: readonly SessionTurnRecord[];
			readonly interrupted: boolean;
		} => {
			const currentApproval = findApprovalById(tx, approval.id);
			if (
				currentApproval === null ||
				currentApproval.sourceType !== "session" ||
				currentApproval.sourceId !== sessionId ||
				currentApproval.sourceTurnId !== turnId ||
				currentApproval.executorGeneration !== generation ||
				generation === null
			) {
				return { entries: [], turns: [], interrupted: false };
			}
			const turn = findTurnById(tx, turnId);
			if (
				turn === null ||
				turn.sessionId !== sessionId ||
				turn.executorGeneration !== generation ||
				(turn.status !== "running" && turn.status !== "recovering")
			) {
				return { entries: [], turns: [], interrupted: false };
			}
			const entries: SessionEntryRecord[] = [];
			const turns: SessionTurnRecord[] = [];
			let minRev = runtimeFor(sessionId).transientRev;
			const noticeEntries = appendProjectedPartsInTx(
				ctx,
				tx,
				sessionId,
				turnId,
				`approval-delivery-failed:${turnId}`,
				[
					noticePart(
						"approval_delivery_failed",
						"The approval decision could not be delivered; the turn was interrupted and nothing was resent.",
					),
				],
				0,
				createdAt,
				minRev,
			);
			entries.push(...noticeEntries);
			minRev = Math.max(minRev, noticeEntries[noticeEntries.length - 1]?.rev ?? minRev);
			const turnRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
			minRev = Math.max(minRev, turnRev);
			updateTurn(ctx, tx, turnId, {
				status: "interrupted",
				errorReason: "approval_delivery_failed",
				finishedAt: createdAt,
				rev: turnRev,
			});
			const updated = findTurnById(tx, turnId);
			if (updated !== null) {
				turns.push(updated);
			}
			const queued = listQueuedTurns(tx, sessionId);
			for (const queuedTurn of queued) {
				const queuedNotice = appendProjectedPartsInTx(
					ctx,
					tx,
					sessionId,
					queuedTurn.id,
					`approval-delivery-queued:${queuedTurn.id}`,
					[
						noticePart(
							"approval_delivery_failed",
							"The earlier turn ended interrupted; this message was not sent.",
						),
					],
					0,
					createdAt,
					minRev,
				);
				entries.push(...queuedNotice);
				minRev = Math.max(minRev, queuedNotice[queuedNotice.length - 1]?.rev ?? minRev);
				const queuedRev = bumpSessionRev(ctx, tx, sessionId, createdAt, minRev);
				minRev = Math.max(minRev, queuedRev);
				updateTurn(ctx, tx, queuedTurn.id, {
					status: "interrupted",
					errorReason: "approval_delivery_failed",
					finishedAt: createdAt,
					rev: queuedRev,
				});
				const updatedQueued = findTurnById(tx, queuedTurn.id);
				if (updatedQueued !== null) {
					turns.push(updatedQueued);
				}
			}
			expireApprovalsForTurn(tx, turnId, "turn_ended");
			return { entries, turns, interrupted: true };
		};
		const publishOutcome = (outcome: {
			readonly entries: readonly SessionEntryRecord[];
			readonly turns: readonly SessionTurnRecord[];
		}): void => {
			const events: Array<{ rev: number; apply: () => void }> = [];
			for (const entry of outcome.entries) {
				events.push({ rev: entry.rev, apply: () => publishEntry(sessionId, entry) });
			}
			for (const turn of outcome.turns) {
				events.push({ rev: turn.rev, apply: () => publishTurn(sessionId, turn) });
				clearTurnRuntime(sessionId, turn.id);
			}
			events.sort((left, right) => left.rev - right.rev);
			for (const event of events) {
				event.apply();
			}
		};
		if (outerTx !== undefined) {
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				apply,
				outerTx,
			);
			outerTx.afterCommit(() => {
				publishOutcome(outcome);
				if (outcome.interrupted) {
					abortExecutorForTurn(sessionId, turnId, generation);
				}
			});
		} else {
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId },
				apply,
				undefined,
			);
			publishOutcome(outcome);
			if (outcome.interrupted) {
				abortExecutorForTurn(sessionId, turnId, generation);
			}
		}
	}

	function resolveToolContext(
		tx: TxScope,
		conversationRef: string,
	): { readonly ok: true; readonly session: SessionRecord; readonly turn: SessionTurnRecord; readonly project: ReturnType<ProjectRepository["findById"]> & object } | { readonly ok: false; readonly reason: string } {
		const session = findSessionByExecutorRef(tx, conversationRef);
		if (session === null) {
			return { ok: false, reason: "session_not_found" };
		}
		if (session.status !== "open" || session.projectId === null) {
			return { ok: false, reason: "session_not_eligible" };
		}
		const project = projectRepository.findById(tx, session.projectId);
		if (project === null || project.status !== "active") {
			return { ok: false, reason: "project_not_active" };
		}
		const active = findActiveTurn(tx, session.id);
		if (active === null || active.status !== "running") {
			return { ok: false, reason: "session_not_eligible" };
		}
		if (
			active.executorGeneration === null ||
			active.executorGeneration !== executor.generation()
		) {
			return { ok: false, reason: "session_not_eligible" };
		}
		if (session.handoffTurnId === active.id) {
			return { ok: false, reason: "handoff_tools_disabled" };
		}
		return { ok: true, session, turn: active, project };
	}

	function resolveSuggestContext(
		tx: TxScope,
		conversationRef: string,
	):
		| { readonly ok: true; readonly session: SessionRecord; readonly turn: SessionTurnRecord }
		| { readonly ok: false; readonly reason: string } {
		const session = findSessionByExecutorRef(tx, conversationRef);
		if (session === null) {
			return { ok: false, reason: "session_not_found" };
		}
		if (session.status !== "open") {
			return { ok: false, reason: "session_not_eligible" };
		}
		const active = findActiveTurn(tx, session.id);
		if (active === null || active.status !== "running") {
			return { ok: false, reason: "session_not_eligible" };
		}
		if (
			active.executorGeneration === null ||
			active.executorGeneration !== executor.generation()
		) {
			return { ok: false, reason: "session_not_eligible" };
		}
		if (session.handoffTurnId === active.id) {
			return { ok: false, reason: "handoff_tools_disabled" };
		}
		return { ok: true, session, turn: active };
	}

	async function readWorkspaceForTool(
		session: SessionRecord,
		turn: SessionTurnRecord,
		path: string,
	): Promise<{ readonly content: string; readonly revision: string } | { readonly error: string }> {
		if (session.projectId === null) {
			return { error: "project_required" };
		}
		try {
			await preflightSessionRoot(session);
		} catch (error) {
			if (error instanceof AppError) return { error: error.code };
			return { error: "workspace_fs_error" };
		}
		try {
			return await authority.runExternal(
				"repo.read",
				{
					origin: "session",
					projectId: session.projectId,
					sessionId: session.id,
					turnId: turn.id,
					generation: executor.generation(),
					target: path,
					path,
				},
				async (permit) => workspaceFs.read(permit, path),
			);
		} catch (error) {
			if (error instanceof AppError) {
				if (error.code === "not_found") {
					return { content: "", revision: "absent" };
				}
				return { error: error.code };
			}
			return { error: "workspace_fs_error" };
		}
	}



	async function revokeApprovalOnConflict(
		session: SessionRecord,
		turn: SessionTurnRecord,
		approval: ApprovalRecord,
		callId: string,
		toolName: string,
	): Promise<void> {
		if (approval.resolutionGrantId !== null) {
			const grantId = approval.resolutionGrantId;
			authority.run(
				"grant.revoke.system",
				{ origin: "system", grantId, projectId: session.projectId, sessionId: session.id },
				(ctx, tx) => {
					authority.grants.revokeLive(ctx, tx, grantId, isoNow(now));
				},
				undefined,
			);
		}
		recordTool(turn.id, {
			callId,
			name: toolName,
			status: "conflict",
			gateRef: approval.id,
		});
	}

	async function toolGate(request: AuroraToolGateRequest): Promise<AuroraToolGateResult> {
		if (shutdownRequested()) {
			return { kind: "block", reason: "daemon_stopping" };
		}
		if (request.toolName === "suggest_command") {
			const suggestContext = unitOfWork(store, (tx) =>
				resolveSuggestContext(tx, request.conversationRef),
			);
			if (!suggestContext.ok) {
				return { kind: "block", reason: suggestContext.reason };
			}
			const invalid = validateSuggestArguments(request.arguments, redaction);
			if (invalid !== null) {
				return { kind: "block", reason: invalid };
			}
			const count = unitOfWork(store, (tx) =>
				countEntriesForTurnKind(
					tx,
					suggestContext.session.id,
					suggestContext.turn.id,
					"run_yourself",
				),
			);
			if (count >= 3) {
				return { kind: "block", reason: "suggest_limit" };
			}
			return { kind: "allow" };
		}
		const context = unitOfWork(store, (tx) => resolveToolContext(tx, request.conversationRef));
		if (!context.ok) {
			return { kind: "block", reason: context.reason };
		}
		const { session, turn, project } = context;
		const capability = toolCapabilityOf(request.toolName);
		if (capability === null) {
			return { kind: "block", reason: "invalid_arguments" };
		}
		if (
			request.toolName === "bash" &&
			typeof request.arguments.command === "string" &&
			request.arguments.command.length > 65536
		) {
			return { kind: "block", reason: "command_too_long" };
		}
		const parsed = parseToolArguments(request.toolName, request.arguments);
		if (parsed === null) {
			return { kind: "block", reason: "invalid_arguments" };
		}
		if (request.existingApprovalId !== undefined) {
			const approval = unitOfWork(store, (tx) => findApprovalById(tx, request.existingApprovalId ?? ""));
			if (approval === null) {
				return { kind: "block", reason: "approval_not_found" };
			}
			if (
				approval.sourceType !== "session" ||
				approval.sourceId !== session.id ||
				approval.sourceTurnId !== turn.id ||
				approval.executorConversationRef !== request.conversationRef ||
				approval.executorTaskRef !== request.taskRef
			) {
				return { kind: "block", reason: "approval_not_found" };
			}
			if (approval.status === "pending") {
				return { kind: "approval", approvalId: approval.id };
			}
			if (approval.status === "denied") {
				return {
					kind: "block",
					reason:
						approval.resolutionNote === null || approval.resolutionNote === ""
							? "Denied by operator"
							: `Denied by operator: ${approval.resolutionNote}`,
				};
			}
			if (approval.status === "replied") {
				return {
					kind: "block",
					reason: `Operator replied: ${approval.resolutionNote ?? ""}`,
				};
			}
			if (approval.status === "expired") {
				return { kind: "block", reason: "Approval expired" };
			}
			if (approval.status === "approved") {
				if (approval.deliveryState === "failed") {
					return { kind: "block", reason: "approval_delivery_failed" };
				}
				return { kind: "approval", approvalId: approval.id };
			}
			return { kind: "block", reason: "approval_not_found" };
		}
		let expectedRevision: string | undefined;
		let targetRead: { content: string; revision: string } | { error: string } = {
			content: "",
			revision: "absent",
		};
		const needsFileRevision = request.toolName === "write" || request.toolName === "edit";
		if (request.toolName !== "bash") {
			const directGrant = unitOfWork(store, (tx) =>
				authority.findEffectiveGrant(tx, {
					capability,
					projectId: project.id,
					sessionId: session.id,
				}),
			);
			if (directGrant !== null) {
				return { kind: "allow" };
			}
		}
		const rechecked = unitOfWork(store, (tx) => resolveToolContext(tx, request.conversationRef));
		if (!rechecked.ok) {
			return { kind: "block", reason: rechecked.reason };
		}
		if (needsFileRevision) {
			targetRead = await readWorkspaceForTool(session, turn, parsed.path);
			if ("error" in targetRead) {
				return { kind: "block", reason: targetRead.error };
			}
			expectedRevision = targetRead.revision;
			if (request.toolName === "edit" && !targetRead.content.includes(parsed.oldText ?? "")) {
				return { kind: "block", reason: "edit_target_not_found" };
			}
		}
		const approvalId = `apr_${sha256Hex(
			JSON.stringify({
				conversationRef: request.conversationRef,
				taskRef: request.taskRef,
				callId: request.callId,
				turnId: turn.id,
				toolName: request.toolName,
				arguments: request.arguments,
			}),
		).slice(0, 32)}`;
		let previewRaw: string;
		let boundTarget: string;
		let contentSha256: string;
		let argv: readonly string[] = [];
		let pathForDigest: string | null = parsed.path;
		let isolation = "workspace";
		let title = `${request.toolName} ${parsed.path}`;
		let prompt = `Allow ${request.toolName} on ${parsed.path}?`;
		if (request.toolName === "read") {
			previewRaw = `Read ${parsed.path}`;
			boundTarget = workspaceTarget(project.id, parsed.path);
			contentSha256 = toolContentSha(request.toolName, parsed);
		} else if (request.toolName === "write") {
			const newContent = parsed.content ?? "";
			previewRaw = unifiedDiff(targetRead.content, newContent, parsed.path);
			boundTarget = workspaceTarget(project.id, parsed.path);
			contentSha256 = toolContentSha(request.toolName, parsed);
		} else if (request.toolName === "edit") {
			const oldText = parsed.oldText ?? "";
			const newText = parsed.newText ?? "";
			const index = targetRead.content.indexOf(oldText);
			const newContent = `${targetRead.content.slice(0, index)}${newText}${targetRead.content.slice(index + oldText.length)}`;
			previewRaw = unifiedDiff(targetRead.content, newContent, parsed.path);
			boundTarget = workspaceTarget(project.id, parsed.path);
			contentSha256 = toolContentSha(request.toolName, parsed);
		} else {
			const command = parsed.command ?? "";
			argv = ["bash", "-lc", command];
			previewRaw = `${JSON.stringify(argv)}\nRuns on this machine as your Linux user, outside any sandbox.`;
			boundTarget = shellTarget(project.id, argv);
			contentSha256 = sha256Hex("");
			pathForDigest = null;
			isolation = "none";
			title = "bash command";
			prompt =
				"Allow this shell command? Runs on this machine as your Linux user, outside any sandbox.";
		}
		const redactedPreview = redaction.redact(previewRaw);
		const previewChanged = redactedPreview !== previewRaw;
		const tooLarge = Buffer.byteLength(redactedPreview, "utf8") > 65536;
		let inspectable = true;
		let preview = redactedPreview;
		if (previewChanged) {
			inspectable = false;
			preview = "Preview hidden because redaction changed the content.";
		} else if (tooLarge) {
			inspectable = false;
			preview = "Preview hidden because it exceeds 64 KiB.";
		}
		const root = approvalRootOf(session, project.rootPath);
		const allowedScopes =
			capability === "shell" ? ["once"] : ["once", "session"];
		const digest = approvalActionDigest({
			tool: request.toolName,
			op: toolOpOf(request.toolName),
			projectId: project.id,
			path: pathForDigest,
			expectedRevision: expectedRevision ?? null,
			argv,
			contentSha256,
			root,
		});
		const createdAt = isoNow(now);
		const redactedTitle = redaction.redact(title);
		const redactedPrompt = redaction.redact(prompt);
		const contextJson = JSON.stringify(
			redaction.redactValue({
				turnId: turn.id,
				callId: request.callId,
				tool: request.toolName,
				capability,
				target: boundTarget,
				preview,
				isolation,
				projectId: project.id,
				root,
				allowedScopes,
			}),
		);
		const record = authority.run(
			"approval.create",
			{
				origin: "system",
				approvalId,
				sessionId: session.id,
				projectId: project.id,
			},
			(ctx, tx): { readonly record: ApprovalRecord; readonly created: boolean } => {
				const existing = findApprovalById(tx, approvalId);
				if (existing !== null) {
					return { record: existing, created: false };
				}
				const checked = resolveToolContext(tx, request.conversationRef);
				if (!checked.ok) {
					throw new AppError(
						"session_not_eligible",
						"The session turn is no longer eligible for effects.",
						409,
					);
				}
				const rev = nextApprovalRev(tx);
				const created: ApprovalRecord = {
					id: approvalId,
					kind: "tool_permission",
					sourceType: "session",
					sourceId: session.id,
					sourceTurnId: turn.id,
					title: redactedTitle,
					prompt: redactedPrompt,
					optionsJson: null,
					contextJson,
					actionDigest: digest,
					inspectable,
					executorGeneration: turn.executorGeneration ?? executor.generation(),
					executorConversationRef: request.conversationRef,
					executorTaskRef: request.taskRef,
					gateKey: approvalId,
					status: "pending",
					resolutionAction: null,
					resolutionNote: null,
					resolutionGrantId: null,
					deliveryState: "none",
					deliveryAttempts: 0,
					rev,
					resolvedAt: null,
					createdAt,
				};
				insertApproval(ctx, tx, created);
				return { record: created, created: true };
			},
			undefined,
		);
		if (record.created) {
			publishApprovalCreatedEvent(record.record);
		}
		recordTool(turn.id, {
			callId: request.callId,
			name: request.toolName,
			status: "awaiting_approval",
			gateRef: approvalId,
		});
		return {
			kind: "approval",
			approvalId,
			...(expectedRevision === undefined ? {} : { expectedRevision }),
		};
	}

	async function toolExecute(
		request: AuroraToolExecuteRequest,
	): Promise<AuroraToolExecuteResult> {
		if (shutdownRequested()) {
			return { output: "daemon_stopping", isError: true };
		}
		if (request.toolName === "suggest_command") {
			const suggestContext = unitOfWork(store, (tx) =>
				resolveSuggestContext(tx, request.conversationRef),
			);
			if (!suggestContext.ok) {
				return { output: suggestContext.reason, isError: true };
			}
			const invalid = validateSuggestArguments(request.arguments, redaction);
			if (invalid !== null) {
				return { output: invalid, isError: true };
			}
			const command = request.arguments.command as string;
			const explanation = request.arguments.explanation;
			const suggestSessionId = suggestContext.session.id;
			const suggestTurnId = suggestContext.turn.id;
			const runtime = runtimeFor(suggestSessionId);
			const createdAt = isoNow(now);
			const outcome = authority.run(
				"session.record",
				{ origin: "system", sessionId: suggestSessionId },
				(
					ctx,
					tx,
				):
					| { readonly kind: "limit" }
					| { readonly kind: "entry"; readonly entry: SessionEntryRecord } => {
					const existing = countEntriesForTurnKind(
						tx,
						suggestSessionId,
						suggestTurnId,
						"run_yourself",
					);
					if (existing >= 3) {
						return { kind: "limit" };
					}
					const payload: Record<string, unknown> = { command };
					if (typeof explanation === "string") {
						payload.explanation = redaction.redact(explanation);
					}
					const entry = appendSessionEntry(ctx, tx, {
						sessionId: suggestSessionId,
						turnId: suggestTurnId,
						role: "system",
						kind: "run_yourself",
						partial: false,
						payloadJson: JSON.stringify(payload),
						createdAt,
						minRev: runtime.transientRev,
					}).entry;
					return { kind: "entry", entry };
				},
				undefined,
			);
			if (outcome.kind === "limit") {
				return { output: "suggest_limit", isError: true };
			}
			touchRuntimeRev(suggestSessionId, outcome.entry.rev);
			publishEntry(suggestSessionId, outcome.entry);
			return { output: "ok" };
		}
		const context = unitOfWork(store, (tx) => resolveToolContext(tx, request.conversationRef));
		if (!context.ok) {
			return { output: context.reason, isError: true };
		}
		const { session, turn, project } = context;
		const capability = toolCapabilityOf(request.toolName);
		if (capability === null) {
			return { output: "invalid_arguments", isError: true };
		}
		if (
			request.toolName === "bash" &&
			typeof request.arguments.command === "string" &&
			request.arguments.command.length > 65536
		) {
			return { output: "command_too_long", isError: true };
		}
		const parsed = parseToolArguments(request.toolName, request.arguments);
		if (parsed === null) {
			return { output: "invalid_arguments", isError: true };
		}
		try {
			await preflightSessionRoot(session);
		} catch (error) {
			if (error instanceof AppError) {
				return { output: error.code, isError: true };
			}
			throw error;
		}
		if (
			request.toolName === "write" &&
			(parsed.content ?? "").includes("[redacted:aurora]")
		) {
			return { output: "redacted_content_write", isError: true };
		}
		if (
			request.toolName === "edit" &&
			(parsed.newText ?? "").includes("[redacted:aurora]")
		) {
			return { output: "redacted_content_write", isError: true };
		}
		let approval: ApprovalRecord | null = null;
		if (request.approvalId !== undefined) {
			approval = unitOfWork(store, (tx) => findApprovalById(tx, request.approvalId ?? ""));
			if (
				approval === null ||
				approval.status !== "approved" ||
				approval.sourceType !== "session" ||
				approval.sourceId !== session.id ||
				approval.sourceTurnId !== turn.id
			) {
				return { output: "bound_grant_missing", isError: true };
			}
			const currentRoot = approvalRootOf(session, project.rootPath);
			const storedRoot = approvalDigestRoot(approval);
			if (
				storedRoot !== null &&
				(storedRoot.kind !== currentRoot.kind || storedRoot.path !== currentRoot.path)
			) {
				return { output: "project_root_changed", isError: true };
			}
			const expectedForDigest =
				request.toolName === "bash" ? null : (request.expectedRevision ?? null);
			const actualDigest = approvalActionDigest({
				tool: request.toolName,
				op: toolOpOf(request.toolName),
				projectId: project.id,
				path: request.toolName === "bash" ? null : parsed.path,
				expectedRevision: expectedForDigest,
				argv: request.toolName === "bash" ? ["bash", "-lc", parsed.command ?? ""] : [],
				contentSha256: toolContentSha(request.toolName, parsed),
				root: storedRoot ?? currentRoot,
			});
			if (actualDigest !== approval.actionDigest) {
				await revokeApprovalOnConflict(
					session,
					turn,
					approval,
					request.callId,
					request.toolName,
				);
				return { output: "approval_action_mismatch", isError: true };
			}
			if (request.toolName === "write" || request.toolName === "edit") {
				const current = await readWorkspaceForTool(session, turn, parsed.path);
				if ("error" in current) {
					return { output: current.error, isError: true };
				}
				if (current.revision !== (request.expectedRevision ?? null)) {
					await revokeApprovalOnConflict(
						session,
						turn,
						approval,
						request.callId,
						request.toolName,
					);
					return { output: "workspace_revision_conflict", isError: true };
				}
			}
		}
		if (request.toolName === "bash" && request.approvalId === undefined) {
			return { output: "bound_grant_missing", isError: true };
		}
		let expectedRevision = request.expectedRevision;
		let currentContent = "";
		if (request.toolName === "write" || request.toolName === "edit") {
			const current = await readWorkspaceForTool(session, turn, parsed.path);
			if ("error" in current) {
				return { output: current.error, isError: true };
			}
			if (expectedRevision !== undefined && expectedRevision !== current.revision) {
				if (approval !== null) {
					await revokeApprovalOnConflict(
						session,
						turn,
						approval,
						request.callId,
						request.toolName,
					);
				} else {
					recordTool(turn.id, {
						callId: request.callId,
						name: request.toolName,
						status: "conflict",
					});
				}
				return { output: "workspace_revision_conflict", isError: true };
			}
			if (expectedRevision === undefined) {
				expectedRevision = current.revision;
			}
			currentContent = current.content;
		}
		let newContent = "";
		if (request.toolName === "write") {
			newContent = parsed.content ?? "";
		} else if (request.toolName === "edit") {
			const oldText = parsed.oldText ?? "";
			const newText = parsed.newText ?? "";
			const index = currentContent.indexOf(oldText);
			if (index === -1) {
				recordTool(turn.id, {
					callId: request.callId,
					name: request.toolName,
					status: "failed",
					gateRef: request.approvalId ?? null,
				});
				return { output: "edit_target_not_found", isError: true };
			}
			newContent = `${currentContent.slice(0, index)}${newText}${currentContent.slice(index + oldText.length)}`;
		}
		recordTool(turn.id, {
			callId: request.callId,
			name: request.toolName,
			status: "running",
			gateRef: request.approvalId ?? null,
		});
		try {
			if (request.toolName === "bash") {
				const argv = ["bash", "-lc", parsed.command ?? ""];
				const controller = new AbortController();
				const controllers = sessionToolControllers.get(session.id) ?? new Set<AbortController>();
				controllers.add(controller);
				sessionToolControllers.set(session.id, controllers);
				if (shutdownRequested()) {
					controller.abort();
				}
				const shellWork = authority.runExternal(
					"shell.exec",
					{
						origin: "session",
						projectId: project.id,
						sessionId: session.id,
						turnId: turn.id,
						generation: executor.generation(),
						argv,
						approvalId: request.approvalId,
					},
					async (permit) => runShell(permit, argv, controller.signal),
				);
				const workSet = sessionShellWork.get(session.id) ?? new Set<Promise<unknown>>();
				workSet.add(shellWork);
				sessionShellWork.set(session.id, workSet);
				try {
					const runResult = await shellWork;
					const combined = `exitCode: ${runResult.exitCode}\n${runResult.stdout}${runResult.stderr}`;
					recordTool(turn.id, {
						callId: request.callId,
						name: request.toolName,
						status: runResult.exitCode === 0 ? "completed" : "failed",
						gateRef: request.approvalId ?? null,
					});
					return {
						output: capRedactedToolOutput(redaction, combined),
						isError: runResult.exitCode !== 0,
					};
				} finally {
					workSet.delete(shellWork);
					if (workSet.size === 0 && sessionShellWork.get(session.id) === workSet) {
						sessionShellWork.delete(session.id);
					}
					controllers.delete(controller);
					if (controllers.size === 0 && sessionToolControllers.get(session.id) === controllers) {
						sessionToolControllers.delete(session.id);
					}
				}
			}
			if (request.toolName === "read") {
				const result = await authority.runExternal(
					"repo.read",
					{
						origin: "session",
						projectId: project.id,
						sessionId: session.id,
						turnId: turn.id,
						generation: executor.generation(),
						target: parsed.path,
						path: parsed.path,
						...(request.approvalId === undefined
							? {}
							: { approvalId: request.approvalId }),
					},
					async (permit) => workspaceFs.read(permit, parsed.path),
				);
				recordTool(turn.id, {
					callId: request.callId,
					name: request.toolName,
					status: "completed",
					gateRef: request.approvalId ?? null,
				});
				return { output: capRedactedToolOutput(redaction, result.content) };
			}
			const result = await authority.runExternal(
				"repo.write",
				{
					origin: "session",
					projectId: project.id,
					sessionId: session.id,
					turnId: turn.id,
					generation: executor.generation(),
					target: parsed.path,
					path: parsed.path,
					...(request.approvalId === undefined ? {} : { approvalId: request.approvalId }),
				},
				async (permit) =>
					workspaceFs.replace(permit, parsed.path, newContent, {
						expectedRevision,
					}),
			);
			recordTool(turn.id, {
				callId: request.callId,
				name: request.toolName,
				status: "completed",
				gateRef: request.approvalId ?? null,
			});
			const written = turnWrittenFiles.get(turn.id) ?? new Set<string>();
			written.add(parsed.path);
			turnWrittenFiles.set(turn.id, written);
			return {
				output:
					request.toolName === "write"
						? `Wrote ${result.bytes} bytes to ${parsed.path}.`
						: `Edited ${parsed.path}.`,
			};
		} catch (error) {
			if (error instanceof EffectIndeterminate) {
				recordTool(turn.id, {
					callId: request.callId,
					name: request.toolName,
					status: "failed",
					gateRef: request.approvalId ?? null,
				});
				return { output: "shell_timeout", isError: true };
			}
			if (error instanceof AppError) {
				if (error.code === "workspace_revision_conflict" && approval !== null) {
					await revokeApprovalOnConflict(
						session,
						turn,
						approval,
						request.callId,
						request.toolName,
					);
					return { output: "workspace_revision_conflict", isError: true };
				}
				recordTool(turn.id, {
					callId: request.callId,
					name: request.toolName,
					status: "failed",
					gateRef: request.approvalId ?? null,
				});
				return { output: error.code, isError: true };
			}
			recordTool(turn.id, {
				callId: request.callId,
				name: request.toolName,
				status: "failed",
				gateRef: request.approvalId ?? null,
			});
			return { output: "workspace_fs_error", isError: true };
		}
	}

	function stopSilentTimer(): void {
		if (silentTimer !== null) {
			clearInterval(silentTimer);
			silentTimer = null;
		}
	}

	function startAuditSweepTimer(): void {
		if (auditSweepTimer !== null || fenced) {
			return;
		}
		const intervalMs = deps.auditSweepMs ?? 60000;
		auditSweepTimer = setInterval(() => {
			if (fenced) return;
			try {
				authority.ageReserved(60 * 60 * 1000);
			} catch (error) {
				logLine(
					`audit_sweep_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}, intervalMs);
		auditSweepTimer.unref?.();
	}

	function startSilentTimer(): void {
		if (silentTimer !== null || fenced) {
			return;
		}
		const intervalMs = deps.silentCheckMs ?? 5000;
		if (intervalMs <= 0) {
			return;
		}
		silentTimer = setInterval(() => {
			if (fenced) {
				return;
			}
			try {
				const activeIds = unitOfWork(store, (tx) =>
					listSessionRecords(tx)
						.filter(
							(session) =>
								session.status === "open" &&
								(findActiveTurn(tx, session.id) !== null ||
									listQueuedTurns(tx, session.id).length > 0),
						)
						.map((session) => session.id),
				);
				for (const id of activeIds) {
					maybeNotifyAgentState(id);
				}
			} catch (error) {
				logLine(
					`silent_check_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}, intervalMs);
		silentTimer.unref?.();
	}

	function setSessionWorktreeState(
		sessionId: string,
		state: SessionRecord["worktreeState"],
		reason: string | null,
	): void {
		const createdAt = isoNow(now);
		authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				updateSession(ctx, tx, sessionId, {
					worktreeState: state,
					worktreeReason: reason,
				});
				bumpSessionRev(ctx, tx, sessionId, createdAt, runtimeFor(sessionId).transientRev);
			},
			undefined,
		);
		leaseProbeCache.delete(sessionId);
		broadcastSession(sessionId);
	}

	function compareAndSetSessionWorktree(
		sessionId: string,
		fromStates: readonly ("leased" | "releasing" | "discarding" | "preserved")[],
		toState: "leased" | "releasing" | "discarding" | "preserved",
		reason: string | null,
	): boolean {
		const createdAt = isoNow(now);
		const changed = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) => {
				const changes = compareAndSetWorktreeState(ctx, tx, sessionId, {
					fromStates,
					toState,
					reason,
					requireClosed: true,
				});
				if (changes === 1) {
					bumpSessionRev(ctx, tx, sessionId, createdAt, runtimeFor(sessionId).transientRev);
				}
				return changes === 1;
			},
			undefined,
		);
		if (changed) broadcastSession(sessionId);
		return changed;
	}

	async function grantWorktreeRelease(
		id: string,
		input: WorktreeReleaseRequest,
	): Promise<SessionDto> {
		return withSessionLock(id, async () => {
			const session = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (session === null) throw sessionNotFound();
			if (session.status === "open") {
				throw new AppError("session_open", "The session is open.", 409);
			}
			if (
				session.worktreeProvider === null ||
				session.worktreeState !== "preserved" ||
				session.projectId === null
			) {
				throw new AppError(
					"worktree_not_preserved",
					"The session has no preserved worktree.",
					409,
				);
			}
			const project = unitOfWork(store, (tx) =>
				projectRepository.findById(tx, session.projectId ?? ""),
			);
			if (project === null) {
				throw new AppError("worktree_not_preserved", "The project was not found.", 409);
			}
			const lease = sessionWorktreeLease(session);
			const sharedCwd = sharedOpenCwd(session.id, lease.path);
			const baseOptions = {
				projectId: project.id,
				sessionId: session.id,
				projectRoot: project.rootPath,
				profileDir,
				lease,
				settings: worktreeSettings(),
				sharedCwd,
				discardIgnored: input.discardIgnored,
				confirmDigest: input.confirmDigest,
				env: process.env,
				now: () => now().getTime(),
			};
			if (input.discardIgnored === true) {
				if (input.confirmDigest === undefined) {
					const inspected = await worktreePool.inspectRelease(baseOptions);
					if (inspected.kind === "released") {
						if (inspected.reason === "external_return") {
							setSessionWorktreeState(id, "released", "external_return");
							const dto = sessionDtoById(id);
							if (dto !== null) return dto;
						}
					}
					throwWorktreeOutcome(inspected);
				}
				const previousReason = session.worktreeReason;
				if (
					!compareAndSetSessionWorktree(id, ["preserved"], "releasing", null)
				) {
					throw new AppError(
						"worktree_not_preserved",
						"The session has no preserved worktree.",
						409,
					);
				}
				const inspected = await worktreePool.inspectRelease(baseOptions);
				if (inspected.kind === "state_changed") {
					setSessionWorktreeState(id, "preserved", previousReason);
					throwWorktreeOutcome(inspected);
				}
				if (inspected.kind === "nested_repository") {
					setSessionWorktreeState(id, "preserved", previousReason);
					throwWorktreeOutcome(inspected);
				}
				if (inspected.kind === "released") {
					setSessionWorktreeState(
						id,
						"released",
						inspected.reason === "external_return" ? "external_return" : inspected.reason,
					);
					const dto = sessionDtoById(id);
					if (dto !== null) return dto;
				}
				if (inspected.kind !== "ready") {
					setSessionWorktreeState(id, "preserved", previousReason);
					throwWorktreeOutcome(inspected);
				}
				const dto = sessionDtoById(id);
				if (dto === null) throw sessionNotFound();
				void releaseWorktreeInBackground(id, {
					discardIgnored: true,
					confirmDigest: input.confirmDigest,
				});
				return dto;
			}
			if (!compareAndSetSessionWorktree(id, ["preserved"], "releasing", null)) {
				throw new AppError(
					"worktree_not_preserved",
					"The session has no preserved worktree.",
					409,
				);
			}
			const dto = sessionDtoById(id);
			if (dto === null) throw sessionNotFound();
			void releaseWorktreeInBackground(id);
			return dto;
		});
	}

	async function grantWorktreeDiscard(
		id: string,
		input: WorktreeDiscardRequest,
	): Promise<{ readonly session: SessionDto; readonly recoveryRef: string }> {
		return withSessionLock(id, async () => {
			const session = unitOfWork(store, (tx) => findSessionById(tx, id));
			if (session === null) throw sessionNotFound();
			if (session.status === "open") {
				throw new AppError("session_open", "The session is open.", 409);
			}
			if (
				session.worktreeProvider === null ||
				session.worktreeState !== "preserved" ||
				session.worktreePath === null ||
				session.projectId === null
			) {
				throw new AppError(
					"worktree_not_preserved",
					"The session has no preserved worktree.",
					409,
				);
			}
			const project = unitOfWork(store, (tx) =>
				projectRepository.findById(tx, session.projectId ?? ""),
			);
			if (project === null) {
				throw new AppError("worktree_not_preserved", "The project was not found.", 409);
			}
			if (
				input.confirmPath !== undefined &&
				input.confirmPath !== session.worktreePath
			) {
				throw new AppError(
					"confirm_mismatch",
					"The confirmed path does not match the worktree.",
					400,
				);
			}
			const lease = sessionWorktreeLease(session);
			const sharedCwd = sharedOpenCwd(session.id, lease.path);
			const confirmPath = input.confirmPath ?? session.worktreePath;
			const baseOptions = {
				projectId: project.id,
				sessionId: session.id,
				projectRoot: project.rootPath,
				profileDir,
				lease,
				settings: worktreeSettings(),
				sharedCwd,
				confirmDigest: input.confirmDigest,
				env: process.env,
				now: () => now().getTime(),
			};
			if (input.confirmPath === undefined || input.confirmDigest === undefined) {
				const inspected = await worktreePool.inspectDiscard({
					...baseOptions,
					confirmPath,
				});
				if (inspected.kind === "released") {
					setSessionWorktreeState(id, "released", "external_return");
					const dto = sessionDtoById(id);
					if (dto !== null) return { session: dto, recoveryRef: "external_return" };
				}
				throwWorktreeOutcome(inspected);
			}
			const previousReason = session.worktreeReason;
			if (!compareAndSetSessionWorktree(id, ["preserved"], "discarding", null)) {
				throw new AppError(
					"worktree_not_preserved",
					"The session has no preserved worktree.",
					409,
				);
			}
			const inspected = await worktreePool.inspectDiscard({
				...baseOptions,
				confirmPath,
			});
			if (inspected.kind !== "ready") {
				if (inspected.kind === "state_changed" || inspected.kind === "nested_repository" || inspected.kind === "worktree_in_use" || inspected.kind === "confirm_mismatch") {
					setSessionWorktreeState(id, "preserved", previousReason);
					throwWorktreeOutcome(inspected);
				}
				if (inspected.kind === "released") {
					setSessionWorktreeState(id, "released", "external_return");
					const dto = sessionDtoById(id);
					if (dto !== null) return { session: dto, recoveryRef: "external_return" };
				}
				setSessionWorktreeState(id, "preserved", previousReason);
				throwWorktreeOutcome(inspected);
			}
			let outcome: ReleaseOutcome;
			try {
				outcome = await authority.runExternal(
					"worktree.discard",
					{ origin: "operator", projectId: project.id, sessionId: session.id },
					async (permit) =>
						await worktreePool.discard(permit, {
							...baseOptions,
							confirmPath,
							confirmDigest: input.confirmDigest,
						}),
				);
			} catch (error) {
				setSessionWorktreeState(id, "preserved", previousReason);
				if (error instanceof AppError) throw error;
				throw new AppError(
					"worktree_discard_failed",
					"The worktree discard failed.",
					502,
				);
			}
			if (outcome.kind === "released") {
				setSessionWorktreeState(
					id,
					"released",
					outcome.reason === "external_return" ? "external_return" : outcome.reason,
				);
				if (outcome.removedIgnored !== undefined && outcome.removedIgnored.length > 0) {
					logLine(
						`worktree_ignored_removed_by_driver: ${outcome.removedIgnored.join(", ")}`,
					);
				}
				const dto = sessionDtoById(id);
				if (dto === null) throw sessionNotFound();
				return { session: dto, recoveryRef: outcome.recoveryRef ?? "none" };
			}
			setSessionWorktreeState(
				id,
				"preserved",
				outcome.kind === "preserved" ? outcome.reason : previousReason,
			);
			if (outcome.kind === "state_changed" || outcome.kind === "nested_repository" || outcome.kind === "worktree_in_use" || outcome.kind === "confirm_mismatch") {
				throwWorktreeOutcome(outcome);
			}
			throw new AppError(
				"worktree_discard_failed",
				"The worktree discard failed.",
				502,
				{ reason: outcome.kind === "discard_failed" ? outcome.reason : outcome.kind },
			);
		});
	}

	async function recoverWorktrees(): Promise<void> {
		const rows = unitOfWork(store, (tx) => listSessionRecords(tx));
		for (const row of rows) {
			if (row.worktreeState === "discarding") {
				setSessionWorktreeState(row.id, "preserved", "discard_unknown");
			}
		}
	}

	async function reconcileWorktrees(): Promise<void> {
		const projects = unitOfWork(store, (tx) =>
			projectRepository.list(tx).filter((project) => project.status === "active"),
		);
		const allRows = unitOfWork(store, (tx) => listSessionRecords(tx));
		const liveCwds = allRows
			.filter((row) => row.status === "open")
			.map((row) => ({ sessionId: row.id, cwd: row.cwd }));
		for (const project of projects) {
			const rows = allRows.filter((row) => row.projectId === project.id);
			const liveStates = new Set(["leased", "releasing", "discarding", "preserved"]);
			const liveRows = rows.filter(
				(row) =>
					row.worktreeProvider !== null &&
					liveStates.has(row.worktreeState ?? "") &&
					(row.status === "open" ||
						row.worktreeState === "preserved" ||
						row.worktreeState === "discarding"),
			);
			const liveLeaseIds = liveRows
				.map((row) => row.worktreeLeaseId)
				.filter((value): value is string => value !== null);
			const livePaths = liveRows
				.filter(
					(row) =>
						row.worktreePath !== null && row.worktreeLeaseHolder !== null,
				)
				.map((row) => ({
					path: row.worktreePath ?? "",
					holder: row.worktreeLeaseHolder ?? "",
				}));
			const closedLeases: WorktreeLease[] = [];
			for (const row of rows) {
				if (
					row.status === "closed" &&
					row.worktreeProvider !== null &&
					(row.worktreeState === "leased" || row.worktreeState === "releasing") &&
					row.worktreePath !== null &&
					row.worktreeLeaseId !== null &&
					row.worktreeLeaseHolder !== null &&
					row.worktreeRootIdentity !== null &&
					row.worktreeGitDir !== null &&
					row.worktreeCommonDir !== null
				) {
					closedLeases.push({
						provider: row.worktreeProvider,
						projectId: project.id,
						sessionId: row.id,
						path: row.worktreePath,
						label: row.worktreeLabel ?? "git",
						leaseId: row.worktreeLeaseId,
						leaseHolder: row.worktreeLeaseHolder,
						rootIdentity: row.worktreeRootIdentity,
						gitDir: row.worktreeGitDir,
						commonDir: row.worktreeCommonDir,
						baseSha: row.worktreeBaseSha ?? "",
						ignoredManifest: parseIgnoredManifest(row.worktreeIgnoredManifest),
					});
				}
			}
			let orphans: readonly { readonly leaseId: string; readonly sessionId: string; readonly path: string; readonly leaseHolder: string; readonly outcome: ReleaseOutcome }[];
			try {
				orphans = await authority.runExternal(
					"worktree.reconcile",
					{ origin: "system", projectId: project.id },
					async (permit) =>
						await worktreePool.reconcile(permit, {
							projectId: project.id,
							projectRoot: project.rootPath,
							profileDir,
							profileTag,
							settings: worktreeSettings(),
							liveLeaseIds,
							livePaths,
							liveCwds,
							closedLeases,
							env: process.env,
							now: () => now().getTime(),
							logger: logLine,
						}),
				);
			} catch (error) {
				logLine(
					`worktree_reconcile_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
				continue;
			}
			for (const orphan of orphans) {
				const row = rows.find(
					(candidate) =>
						candidate.worktreeLeaseId === orphan.leaseId &&
						liveStates.has(candidate.worktreeState ?? ""),
				) ?? rows.find(
					(candidate) =>
						candidate.worktreePath === orphan.path &&
						candidate.worktreeLeaseHolder === orphan.leaseHolder &&
						liveStates.has(candidate.worktreeState ?? ""),
				);
				if (row === undefined) continue;
				if (orphan.outcome.kind === "released") {
					setSessionWorktreeState(
						row.id,
						"released",
						orphan.outcome.reason === "external_return"
							? "external_return"
							: orphan.outcome.reason === "released"
								? null
								: orphan.outcome.reason,
					);
				} else if (orphan.outcome.kind === "preserved") {
					setSessionWorktreeState(row.id, "preserved", orphan.outcome.reason);
				}
			}
		}
	}

	async function buildSessionDiff(
		session: SessionRecord,
		onlyPaths?: readonly string[],
	): Promise<SessionDiffResponse> {
		const pathFilter = onlyPaths === undefined ? null : new Set(onlyPaths);
		let rootPath: string;
		let gitDir: string;
		let kind: "worktree" | "project" | "cwd";
		let label: string;
		let worktreePath: string | null = null;
		let baseRef = "HEAD";
		if (session.worktreeProvider !== null) {
			const state = session.worktreeState;
			if (state === "released") throw diffUnavailable("worktree_released");
			if (state === "lost") throw diffUnavailable("worktree_lost");
			if (state === "releasing" || state === "discarding") {
				throw diffUnavailable("worktree_released");
			}
			if (session.worktreePath === null || session.worktreeGitDir === null || session.worktreeRootIdentity === null) {
				throw diffUnavailable("no_git_root");
			}
			if (state === "leased") {
				if (session.status !== "open") throw diffUnavailable("worktree_released");
				const liveness = await probeSessionLease(session);
				if (liveness === "gone") {
					markSessionWorktreeLost(session.id);
					throw new AppError("worktree_lost", "The worktree lease is gone.", 409);
				}
				if (liveness === "error") {
					throw new AppError("root_unavailable", "The session root is unavailable.", 409);
				}
				try {
					verifySessionWorktreeIdentity(session);
				} catch {
					throw new AppError("root_unavailable", "The session root is unavailable.", 409);
				}
			}
			rootPath = session.worktreePath;
			gitDir = session.worktreeGitDir;
			kind = "worktree";
			label = session.worktreeLabel ?? "";
			worktreePath = session.worktreePath;
			baseRef = session.worktreeBaseSha ?? "HEAD";
		} else if (session.projectId !== null) {
			const project = unitOfWork(store, (tx) =>
				projectRepository.findById(tx, session.projectId ?? ""),
			);
			if (project === null) throw diffUnavailable("no_git_root");
			rootPath = project.rootPath;
			let realRoot: string;
			try {
				realRoot = realpathSync(rootPath);
			} catch {
				realRoot = rootPath;
			}
			if (isDeniedRootPath(realRoot, profileDir)) throw diffUnavailable("no_git_root");
			const pointer = sessionGitPointer(rootPath);
			if (pointer === null) throw diffUnavailable("no_git_root");
			gitDir = pointer;
			kind = "project";
			label = "";
		} else {
			rootPath = session.cwd;
			let realRoot: string;
			try {
				realRoot = realpathSync(rootPath);
			} catch {
				realRoot = rootPath;
			}
			if (isDeniedRootPath(realRoot, profileDir)) throw diffUnavailable("no_git_root");
			const pointer = sessionGitPointer(rootPath);
			if (pointer === null) throw diffUnavailable("no_git_root");
			gitDir = pointer;
			kind = "cwd";
			label = "";
		}
		const deadline = Date.now() + DIFF_DEADLINE_MS;
		const runDiffGit = async (args: readonly string[]): Promise<string> => {
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw diffTimeout();
			const result = await gitRunAsync(args, {
				gitDir,
				workTree: rootPath,
				timeoutMs: remaining,
				maxBytes: 8 * 1024 * 1024,
			});
			if (result.timedOut || result.truncated) throw diffTimeout();
			if (result.exitCode !== 0) throw diffUnavailable("no_git_root");
			return result.stdout;
		};
		const headResult = await gitRunAsync(["rev-parse", "HEAD"], {
			gitDir,
			workTree: rootPath,
			timeoutMs: 3000,
			maxBytes: 4096,
		});
		const headSha = headResult.exitCode === 0 ? headResult.stdout.trim() : "";
		let baseSha = headSha;
		if (baseRef !== "HEAD" && baseRef !== "") {
			const baseResult = await gitRunAsync(["rev-parse", baseRef], {
				gitDir,
				workTree: rootPath,
				timeoutMs: 3000,
				maxBytes: 4096,
			});
			if (baseResult.exitCode === 0) baseSha = baseResult.stdout.trim();
		}
		const pathspec =
			pathFilter === null
				? []
				: ["--", ...[...pathFilter].map((path) => `:(literal)${path}`)];
		const nameStatusOut = await runDiffGit([
			"diff",
			"--name-status",
			"-z",
			"-M",
			baseRef,
			...(pathFilter === null ? pathspec : []),
		]);
		const numstatOut = await runDiffGit([
			"diff",
			"--numstat",
			"-z",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"-M",
			baseRef,
			...pathspec,
		]);
		const rawDiff = await runDiffGit([
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"-M",
			"-z",
			baseRef,
			...pathspec,
		]);
		const untrackedArgs = ["ls-files", "--others", "--exclude-standard", "-z"];
		if (pathFilter !== null) {
			untrackedArgs.push("--", ...[...pathFilter].map((path) => `:(literal)${path}`));
		}
		const untrackedOut = await runDiffGit(untrackedArgs);
		const parsedTracked = parseNameStatusZ(nameStatusOut);
		const tracked =
			pathFilter === null
				? parsedTracked
				: parsedTracked.filter((file) => pathFilter.has(file.path));
		const stats = parseNumstatZ(numstatOut);
		const sections = splitDiffSections(rawDiff);
		const sectionByPath = new Map<string, string>();
		for (const section of sections) {
			const sectionPath = sectionPathOf(section);
			if (sectionPath !== null) sectionByPath.set(sectionPath, section);
		}
		const untracked = untrackedOut
			.split("\0")
			.filter((path) => path !== "")
			.filter((path) => pathFilter === null || pathFilter.has(path));
		const files: SessionDiffFile[] = [];
		let truncated = false;
		let unified = "";
		let stopped = false;
		const appendSection = (section: string, fileCap = DIFF_FILE_CAP_BYTES): string => {
			const capped = capDiffSection(section, fileCap);
			if (capped.truncated) truncated = true;
			if (stopped) return capped.text;
			const remaining = DIFF_GLOBAL_CAP_BYTES - Buffer.byteLength(unified, "utf8");
			if (remaining <= 0) {
				stopped = true;
				truncated = true;
				return capped.text;
			}
			const full = `${unified}${unified === "" ? "" : "\n"}${capped.text}`;
			if (Buffer.byteLength(full, "utf8") <= DIFF_GLOBAL_CAP_BYTES) {
				unified = full;
				return capped.text;
			}
			const partial = capDiffSection(
				`${unified}${unified === "" ? "" : "\n"}${capped.text}`,
				DIFF_GLOBAL_CAP_BYTES,
			);
			unified = partial.text;
			truncated = true;
			stopped = true;
			return capped.text;
		};
		for (const file of tracked.slice(0, DIFF_MAX_FILES)) {
			const stat = stats.get(file.path);
			const added = stat?.added ?? 0;
			const removed = stat?.removed ?? 0;
			const sensitive =
				isSensitivePath(file.path) ||
				(file.oldPath !== undefined && isSensitivePath(file.oldPath));
			if (sensitive) {
				files.push({
					path: redaction.redact(file.path),
					status: file.status,
					added: 0,
					removed: 0,
					binary: false,
					contentOmitted: "sensitive",
				});
				continue;
			}
			const section = sectionByPath.get(file.path) ?? "";
			const binary = stat?.binary === true || section.includes("Binary files ");
			if (binary) {
				files.push({
					path: redaction.redact(file.path),
					status: file.status,
					added: 0,
					removed: 0,
					binary: true,
					contentOmitted: null,
				});
				continue;
			}
			files.push({
				path: redaction.redact(file.path),
				status: file.status,
				added,
				removed,
				binary: false,
				contentOmitted: null,
			});
			if (section !== "") appendSection(section);
		}
		if (tracked.length + untracked.length > DIFF_MAX_FILES || tracked.length > DIFF_MAX_FILES) {
			truncated = true;
		}
		const remainingFiles = Math.max(0, DIFF_MAX_FILES - files.length);
		const rootOpen = openRootDirectory(rootPath);
		try {
			for (const relPath of untracked.slice(0, remainingFiles)) {
				if (isSensitivePath(relPath)) {
					files.push({
						path: redaction.redact(relPath),
						status: "?",
						added: 0,
						removed: 0,
						binary: false,
						contentOmitted: "sensitive",
					});
					continue;
				}
				if (rootOpen.fd < 0) {
					files.push({
						path: redaction.redact(relPath),
						status: "?",
						added: 0,
						removed: 0,
						binary: false,
						contentOmitted: "not_regular",
					});
					continue;
				}
				const opened = openBeneathConstrained(
					rootOpen.fd,
					relPath,
					OPEN_PATH_FLAG | 0x20000 | 0x80000,
					0,
					{ noSymlinks: false },
				);
				if (opened.fd < 0) {
					files.push({
						path: redaction.redact(relPath),
						status: "?",
						added: 0,
						removed: 0,
						binary: false,
						contentOmitted: "not_regular",
					});
					continue;
				}
				try {
					const fileStats = fstatSync(opened.fd, { bigint: true });
					if (fileStats.isSymbolicLink()) {
						files.push({
							path: redaction.redact(relPath),
							status: "?",
							added: 0,
							removed: 0,
							binary: false,
							contentOmitted: "symlink",
						});
						continue;
					}
					if (!fileStats.isFile() || fileStats.nlink !== 1n) {
						files.push({
							path: redaction.redact(relPath),
							status: "?",
							added: 0,
							removed: 0,
							binary: false,
							contentOmitted: "not_regular",
						});
						continue;
					}
					const readFd = openProcFdReadOnly(opened.fd);
					try {
						const cap = Math.min(Number(fileStats.size), DIFF_UNTRACKED_READ_CAP);
						const buffer = Buffer.alloc(cap);
						let offset = 0;
						while (offset < cap) {
							const read = readSync(readFd, buffer, offset, cap - offset, offset);
							if (read <= 0) break;
							offset += read;
						}
						const bytes = buffer.subarray(0, offset);
						const binary = bytes.subarray(0, 8192).includes(0);
						if (binary) {
							files.push({
								path: redaction.redact(relPath),
								status: "?",
								added: 0,
								removed: 0,
								binary: true,
								contentOmitted: null,
							});
							continue;
						}
						const content = bytes.toString("utf8");
						const contentLines = content === "" ? [] : content.replace(/\n$/, "").split("\n");
						if (Number(fileStats.size) > DIFF_UNTRACKED_READ_CAP) truncated = true;
						files.push({
							path: redaction.redact(relPath),
							status: "?",
							added: contentLines.length,
							removed: 0,
							binary: false,
							contentOmitted: null,
						});
						const section = [
							`diff --git a/${relPath} b/${relPath}`,
							"new file mode 100644",
							"--- /dev/null",
							`+++ b/${relPath}`,
							`@@ -0,0 +1,${contentLines.length} @@`,
							...contentLines.map((line) => `+${line}`),
						].join("\n");
						appendSection(section);
					} finally {
						closeSync(readFd);
					}
				} finally {
					closeSync(opened.fd);
				}
			}
		} finally {
			if (rootOpen.fd >= 0) closeSync(rootOpen.fd);
		}
		// Git omits special files (FIFOs, sockets, devices) from untracked listings.
		let ignoredOut = "";
		try {
			ignoredOut = await runDiffGit([
				"status",
				"--porcelain=v1",
				"-z",
				"--ignored=matching",
				"--untracked-files=normal",
			]);
		} catch {
			ignoredOut = "";
		}
		const ignoredPrefixes = ignoredOut
			.split("\0")
			.filter((token) => token.startsWith("!! "))
			.map((token) => token.slice(3).replace(/\/+$/, ""));
		const specialFiles: string[] = [];
		let scanned = 0;
		const specialDeadline = Math.min(deadline, Date.now() + 1000);
		const walkSpecial = (relDir: string): void => {
			if (scanned >= 20000 || Date.now() > specialDeadline) return;
			let names: string[];
			try {
				names = readdirSync(relDir === "" ? rootPath : `${rootPath}/${relDir}`);
			} catch {
				return;
			}
			for (const name of names) {
				if (scanned >= 20000 || Date.now() > specialDeadline) return;
				if (name.toLowerCase() === ".git") continue;
				const rel = relDir === "" ? name : `${relDir}/${name}`;
				if (ignoredPrefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
					continue;
				}
				if (pathFilter !== null && !pathFilter.has(rel) && ![...pathFilter].some((filter) => filter.startsWith(`${rel}/`))) {
					continue;
				}
				scanned += 1;
				let entryStats: ReturnType<typeof lstatSync>;
				try {
					entryStats = lstatSync(`${rootPath}/${rel}`);
				} catch {
					continue;
				}
				if (entryStats.isSymbolicLink()) continue;
				if (entryStats.isDirectory()) {
					walkSpecial(rel);
					continue;
				}
				if (!entryStats.isFile()) {
					specialFiles.push(rel);
				}
			}
		};
		if (files.length < DIFF_MAX_FILES) walkSpecial("");
		for (const relPath of specialFiles) {
			if (files.length >= DIFF_MAX_FILES) {
				truncated = true;
				break;
			}
			if (files.some((file) => file.path === redaction.redact(relPath))) continue;
			files.push({
				path: redaction.redact(relPath),
				status: "?",
				added: 0,
				removed: 0,
				binary: false,
				contentOmitted: "not_regular",
			});
		}
		return {
			files,
			unifiedDiff: redaction.redact(unified),
			truncated,
			worktreePath,
			root: {
				kind,
				path: redaction.redact(rootPath),
				label: redaction.redact(label),
			},
			base: { sha: baseSha },
			head: { sha: headSha },
		};
	}

	async function getSessionDiff(id: string): Promise<SessionDiffResponse> {
		const session = unitOfWork(store, (tx) => findSessionById(tx, id));
		if (session === null) throw sessionNotFound();
		return await buildSessionDiff(session);
	}

	async function appendDiffCard(
		sessionId: string,
		turnId: string,
		paths: readonly string[],
	): Promise<void> {
		const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
		if (session === null) return;
		let diff: SessionDiffResponse;
		try {
			diff = await buildSessionDiff(session, paths);
		} catch (error) {
			logLine(
				`diff_card_failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			return;
		}
		if (diff.files.length === 0) return;
		const capped = capDiffSection(diff.unifiedDiff, DIFF_FILE_CAP_BYTES);
		const createdAt = isoNow(now);
		const runtime = runtimeFor(sessionId);
		const entry = authority.run(
			"session.record",
			{ origin: "system", sessionId },
			(ctx, tx) =>
				appendSessionEntry(ctx, tx, {
					sessionId,
					turnId,
					role: "system",
					kind: "diff_card",
					partial: false,
					payloadJson: JSON.stringify({
						title: `${diff.files.length} arquivos alterados`,
						diff: capped.text,
						truncated: diff.truncated || capped.truncated,
					}),
					createdAt,
					minRev: runtime.transientRev,
				}).entry,
			undefined,
		);
		touchRuntimeRev(sessionId, entry.rev);
		publishEntry(sessionId, entry);
	}

	function listSnapshotSessions(): readonly SessionDto[] {
		return unitOfWork(store, (tx) => {
			const rows = listSessionRecords(tx);
			const open = rows.filter((session) => session.status === "open");
			const chosen = new Set(open.map((session) => session.id));
			const worktreePending = rows.filter(
				(session) =>
					!chosen.has(session.id) &&
					(session.worktreeState === "releasing" || session.worktreeState === "preserved"),
			);
			for (const session of worktreePending) {
				chosen.add(session.id);
			}
			const otherClosed = rows
				.filter((session) => session.status === "closed" && !chosen.has(session.id))
				.toSorted((left, right) => {
					if (left.lastActiveAt === right.lastActiveAt) return left.id.localeCompare(right.id);
					return left.lastActiveAt < right.lastActiveAt ? 1 : -1;
				})
				.slice(0, 50);
			const otherClosedIds = new Set(otherClosed.map((session) => session.id));
			const selected = rows.filter(
				(session) => chosen.has(session.id) || otherClosedIds.has(session.id),
			);
			return selected.map((session) => {
				const headSeq = maxEntrySeq(tx, session.id);
				const active = findActiveTurn(tx, session.id);
				return buildSessionDtoInTx(
					tx,
					session,
					headSeq,
					active?.id ?? null,
					runtimes.get(session.id)?.lastActivityAt ?? null,
				);
			});
		});
	}

	async function terminateShells(deadlineMs: number): Promise<void> {
		abortAllToolCalls();
		const remaining = deadlineMs - Date.now();
		await shellRunner.terminateAll(
			remaining > 100 ? Math.min(remaining - 100, 5000) : 50,
		);
	}

	async function closeExecutor(deadlineMs: number): Promise<void> {
		await executor.close(deadlineMs);
	}

	startSilentTimer();
	startAuditSweepTimer();

	return {
		createSession: createSession as PiSessionService["createSession"],
		listSessions,
		updateSession: updateSessionService,
		sendMessage,
		openSessionEvents,
		abortSession,
		closeSession,
		handoffSession,
		runYourself,
		runYourselfResult,
		listModels,
		grantWorktreeRelease,
		grantWorktreeDiscard,
		probeSessionLease,
		markSessionWorktreeLost,
		getSessionDiff,
		recoverWorktrees,
		reconcileWorktrees,
		forkSession,
		toolGate,
		toolExecute,
		deliverApproval,
		markApprovalDeliveryFailed,
		reconcileRecovering,
		handleExecutorUnavailable,
		fence,
		closeStreams,
		countActiveSessions() {
			return unitOfWork(store, (tx) => countActiveSessionRows(tx));
		},
		onSessionChanged(listener) {
			sessionChangeListeners.add(listener);
			return () => {
				sessionChangeListeners.delete(listener);
			};
		},
		notifySessionChanged(sessionId) {
			broadcastSession(sessionId);
		},
		listSnapshotSessions,
		hub,
		terminateShells,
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

export function listModelsRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/models",
		handler: () => jsonResponse(200, { models: service.listModels() }),
	};
}

export function handoffSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/handoff",
		bodySchema: {
			safeParse(input: unknown) {
				return handoffRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues"],
		handler: async ({ params, body }) => {
			const input = body as HandoffRequest;
			const result = await service.handoffSession(params.id ?? "", input);
			return jsonResponse(202, result);
		},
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
		allowedDetails: ["issues", "detail", "diagnostic"],
		handler: async ({ body }) => {
			const input = body as CreateSessionRequest;
			const session = await Promise.resolve(service.createSession(input));
			return jsonResponse(201, { session });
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
		allowedDetails: ["nearestSafeSeq", "issues", "detail", "diagnostic"],
		handler: async ({ params, body }) => {
			const input = body as ForkRequest | undefined;
			const session = await service.forkSession(params.id ?? "", input);
			return jsonResponse(201, { session });
		},
	};
}

export function worktreeReleaseRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/worktree/release",
		optionalBody: true,
		bodySchema: {
			safeParse(input: unknown) {
				return worktreeReleaseRequestSchema.safeParse(input ?? {});
			},
		},
		allowedDetails: [
			"issues",
			"nonDisposable",
			"nonDisposableCount",
			"disposableCount",
			"nestedRepositories",
			"digest",
			"count",
			"paths",
			"reason",
			"body",
		],
		handler: async ({ params, body }) => {
			const input = body as WorktreeReleaseRequest;
			const session = await service.grantWorktreeRelease(
				params.id ?? "",
				input,
			);
			return jsonResponse(202, { session });
		},
	};
}

export function worktreeDiscardRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/worktree/discard",
		bodySchema: {
			safeParse(input: unknown) {
				return worktreeDiscardRequestSchema.safeParse(input);
			},
		},
		allowedDetails: [
			"issues",
			"changed",
			"changedCount",
			"unlandedCommits",
			"ignored",
			"ignoredCount",
			"nestedRepositories",
			"digest",
			"paths",
			"reason",
			"body",
		],
		handler: async ({ params, body }) => {
			const input = body as WorktreeDiscardRequest;
			const result = await service.grantWorktreeDiscard(
				params.id ?? "",
				input,
			);
			return jsonResponse(200, result);
		},
	};
}

export function runYourselfRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/run-yourself",
		bodySchema: {
			safeParse(input: unknown) {
				return runYourselfRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues", "detail"],
		handler: async ({ params, body }) => {
			const input = body as RunYourselfRequest;
			const result = await service.runYourself(params.id ?? "", input);
			return jsonResponse(201, result);
		},
	};
}

export function runYourselfResultRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/sessions/:id/run-yourself/:operationId/result",
		bodySchema: {
			safeParse(input: unknown) {
				return runYourselfResultRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["issues", "detail"],
		handler: async ({ params, body }) => {
			const input = body as RunYourselfResultRequest;
			const result = await service.runYourselfResult(
				params.id ?? "",
				params.operationId ?? "",
				input,
			);
			return jsonResponse(200, result);
		},
	};
}

export function diffSessionRoute(service: PiSessionService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/sessions/:id/diff",
		allowedDetails: ["reason"],
		handler: async ({ params }) => {
			const diff = await service.getSessionDiff(params.id ?? "");
			return jsonResponse(200, diff);
		},
	};
}

export function recoverHandoffsBeforeBind(store: Store, authority: Authority): void {
	const createdAt = new Date().toISOString();
	const withMarkers = unitOfWork(store, (tx) =>
		listSessionRecords(tx).filter((session) => session.handoffTurnId !== null),
	);
	for (const session of withMarkers) {
		authority.run(
			"session.recover",
			{ origin: "system", sessionId: session.id },
			(ctx, tx) => {
				const current = findSessionById(tx, session.id);
				if (current === null || current.handoffTurnId === null) return;
				appendSessionEntry(ctx, tx, {
					sessionId: session.id,
					turnId: null,
					role: "system",
					kind: "notice",
					partial: false,
					payloadJson: JSON.stringify({
						code: "handoff_failed",
						reason: "daemon_restart",
						text: "Handoff falhou (daemon_restart); nada foi criado.",
					}),
					createdAt,
					minRev: 0,
				});
				clearHandoffMarker(ctx, tx, session.id, current.handoffTurnId);
			},
			undefined,
		);
	}
}

export function recoverSessionsBeforeBind(store: Store, authority: Authority): void {
	const createdAt = new Date().toISOString();
	const discarding = unitOfWork(store, (tx) =>
		listSessionRecords(tx).filter((session) => session.worktreeState === "discarding"),
	);
	for (const session of discarding) {
		authority.run(
			"session.record",
			{ origin: "system", sessionId: session.id },
			(ctx, tx) => {
				updateSession(ctx, tx, session.id, {
					worktreeState: "preserved",
					worktreeReason: "discard_unknown",
				});
				bumpSessionRev(ctx, tx, session.id, createdAt, 0);
			},
			undefined,
		);
	}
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

export function recoverApprovalsBeforeBind(store: Store, authority: Authority): void {
	const createdAt = new Date().toISOString();
	const pending = unitOfWork(store, (tx) => listPendingApprovals(tx));
	for (const approval of pending) {
		authority.run(
			"approval.expire",
			{
				origin: "system",
				approvalId: approval.id,
				sessionId: approval.sourceType === "session" ? approval.sourceId : null,
			},
			(ctx, tx) => {
				const current = findApprovalById(tx, approval.id);
				if (current === null || current.status !== "pending") {
					return;
				}
				const rev = nextApprovalRev(tx);
				resolveApprovalConditional(ctx, tx, approval.id, {
					status: "expired",
					resolutionAction: null,
					resolutionNote: "daemon_restart",
					rev,
					resolvedAt: createdAt,
				});
				if (current.resolutionGrantId !== null) {
					const grantId = current.resolutionGrantId;
					const grant = authority.grants.findById(tx, grantId);
					if (grant !== null && (grant.scope === "once" || grant.boundApprovalId !== null)) {
						authority.run(
							"grant.revoke.system",
							{ origin: "system", grantId },
							(gctx, gtx) => {
								authority.grants.revokeLive(gctx, gtx, grantId, createdAt);
							},
							tx,
						);
					}
				}
			},
			undefined,
		);
	}
	const pendingDelivery = unitOfWork(store, (tx) => listApprovedPendingDeliveryApprovals(tx));
	for (const approval of pendingDelivery) {
		authority.run(
			"approval.deliver",
			{
				origin: "system",
				approvalId: approval.id,
				sessionId: approval.sourceType === "session" ? approval.sourceId : null,
			},
			(ctx, tx) => {
				const current = findApprovalById(tx, approval.id);
				if (current === null || current.status !== "approved") {
					return;
				}
				const rev = nextApprovalRev(tx);
				updateApproval(ctx, tx, approval.id, {
					deliveryState: "failed",
					deliveryAttempts: current.deliveryAttempts,
					rev,
				});
				if (current.resolutionGrantId !== null) {
					const grantId = current.resolutionGrantId;
					const grant = authority.grants.findById(tx, grantId);
					if (grant !== null && (grant.scope === "once" || grant.boundApprovalId !== null)) {
						authority.run(
							"grant.revoke.system",
							{ origin: "system", grantId },
							(gctx, gtx) => {
								authority.grants.revokeLive(gctx, gtx, grantId, createdAt);
							},
							tx,
						);
					}
				}
			},
			undefined,
		);
	}
}
