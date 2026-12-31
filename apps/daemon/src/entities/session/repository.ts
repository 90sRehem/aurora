import { and, eq, inArray, sql } from "drizzle-orm";
import type {
	EntryKind,
	EntryRole,
	PermissionMode,
	ThinkingLevel,
	TurnErrorReason,
	TurnStatus,
} from "@aurora/contracts";
import { assertEffectContextOpen, type EffectContext } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { session, sessionEntry, sessionTurn, type SessionEntryRow, type SessionRow, type SessionTurnRow } from "./schema";

export type SessionStatus = "open" | "closed";
export type ExecutorState = "ready" | "forking" | "diverged";

export type SessionRecord = {
	readonly id: string;
	readonly projectId: string | null;
	readonly cwd: string;
	readonly title: string;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly permissionMode: PermissionMode;
	readonly status: SessionStatus;
	readonly executorRef: string | null;
	readonly executorState: ExecutorState;
	readonly forkedFromSessionId: string | null;
	readonly forkedAtSeq: number | null;
	readonly rev: number;
	readonly lastActiveAt: string;
	readonly createdAt: string;
	readonly closedAt: string | null;
	readonly worktreeProvider: WorktreeProvider | null;
	readonly worktreePath: string | null;
	readonly worktreeLabel: string | null;
	readonly worktreeLeaseId: string | null;
	readonly worktreeLeaseHolder: string | null;
	readonly worktreeRootIdentity: string | null;
	readonly worktreeGitDir: string | null;
	readonly worktreeCommonDir: string | null;
	readonly worktreeBaseSha: string | null;
	readonly worktreeIgnoredManifest: string | null;
	readonly worktreeState: WorktreeState | null;
	readonly worktreeReason: string | null;
	readonly handoffTurnId: string | null;
	readonly handoffRequestId: string | null;
	readonly handoffRequestedAt: string | null;
	readonly settledAt: string | null;
};

export type WorktreeProvider = "fob" | "git";
export type WorktreeState = "leased" | "releasing" | "discarding" | "released" | "preserved" | "lost";

export type SessionTurnRecord = {
	readonly id: string;
	readonly sessionId: string;
	readonly status: TurnStatus;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly providerCalls: 0 | 1;
	readonly errorReason: TurnErrorReason | null;
	readonly executorGeneration: string | null;
	readonly executorRef: string | null;
	readonly usageJson: string | null;
	readonly rev: number;
	readonly createdAt: string;
	readonly startedAt: string | null;
	readonly finishedAt: string | null;
};

export type SessionEntryRecord = {
	readonly sessionId: string;
	readonly seq: number;
	readonly turnId: string | null;
	readonly role: EntryRole;
	readonly kind: EntryKind;
	readonly partial: boolean;
	readonly payloadJson: string;
	readonly rev: number;
	readonly execKey: string | null;
	readonly requestId: string | null;
	readonly executorRef: string | null;
	readonly createdAt: string;
};

export type AppendEntryResult = {
	readonly entry: SessionEntryRecord;
	readonly sessionRev: number;
};

export type NewSessionEntry = {
	readonly sessionId: string;
	readonly turnId: string | null;
	readonly role: EntryRole;
	readonly kind: EntryKind;
	readonly partial: boolean;
	readonly payloadJson: string;
	readonly execKey?: string | null;
	readonly requestId?: string | null;
	readonly executorRef?: string | null;
	readonly createdAt: string;
	readonly minRev?: number;
};

export type SessionPatch = Partial<{
	readonly title: string;
	readonly modelRef: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly permissionMode: PermissionMode;
	readonly status: SessionStatus;
	readonly executorRef: string | null;
	readonly executorState: ExecutorState;
	readonly forkedFromSessionId: string | null;
	readonly forkedAtSeq: number | null;
	readonly closedAt: string | null;
	readonly worktreeProvider: WorktreeProvider | null;
	readonly worktreePath: string | null;
	readonly worktreeLabel: string | null;
	readonly worktreeLeaseId: string | null;
	readonly worktreeLeaseHolder: string | null;
	readonly worktreeRootIdentity: string | null;
	readonly worktreeGitDir: string | null;
	readonly worktreeCommonDir: string | null;
	readonly worktreeBaseSha: string | null;
	readonly worktreeIgnoredManifest: string | null;
	readonly worktreeState: WorktreeState | null;
	readonly worktreeReason: string | null;
	readonly handoffTurnId: string | null;
	readonly handoffRequestId: string | null;
	readonly handoffRequestedAt: string | null;
	readonly settledAt: string | null;
}>;

export type TurnPatch = Partial<{
	readonly status: TurnStatus;
	readonly providerCalls: 0 | 1;
	readonly errorReason: TurnErrorReason | null;
	readonly executorGeneration: string | null;
	readonly executorRef: string | null;
	readonly usageJson: string | null;
	readonly rev: number;
	readonly startedAt: string | null;
	readonly finishedAt: string | null;
}>;

function changesOf(result: unknown): number {
	if (typeof result === "object" && result !== null && "changes" in result) {
		const changes = (result as { changes?: unknown }).changes;
		return typeof changes === "number" ? changes : 0;
	}
	return 0;
}

function toSession(row: SessionRow): SessionRecord {
	return {
		id: row.id,
		projectId: row.projectId,
		cwd: row.cwd,
		title: row.title,
		modelRef: row.modelRef,
		thinkingLevel: row.thinkingLevel as ThinkingLevel,
		permissionMode: row.permissionMode as PermissionMode,
		status: row.status as SessionStatus,
		executorRef: row.executorRef,
		executorState: row.executorState as ExecutorState,
		forkedFromSessionId: row.forkedFromSessionId,
		forkedAtSeq: row.forkedAtSeq,
		rev: row.rev,
		lastActiveAt: row.lastActiveAt,
		createdAt: row.createdAt,
		closedAt: row.closedAt,
		worktreeProvider: row.worktreeProvider as WorktreeProvider | null,
		worktreePath: row.worktreePath,
		worktreeLabel: row.worktreeLabel,
		worktreeLeaseId: row.worktreeLeaseId,
		worktreeLeaseHolder: row.worktreeLeaseHolder,
		worktreeRootIdentity: row.worktreeRootIdentity,
		worktreeGitDir: row.worktreeGitDir,
		worktreeCommonDir: row.worktreeCommonDir,
		worktreeBaseSha: row.worktreeBaseSha,
		worktreeIgnoredManifest: row.worktreeIgnoredManifest,
		worktreeState: row.worktreeState as WorktreeState | null,
		worktreeReason: row.worktreeReason,
		handoffTurnId: row.handoffTurnId,
		handoffRequestId: row.handoffRequestId,
		handoffRequestedAt: row.handoffRequestedAt,
		settledAt: row.settledAt,
	};
}

function toTurn(row: SessionTurnRow): SessionTurnRecord {
	return {
		id: row.id,
		sessionId: row.sessionId,
		status: row.status as TurnStatus,
		modelRef: row.modelRef,
		thinkingLevel: row.thinkingLevel as ThinkingLevel,
		providerCalls: row.providerCalls === 1 ? 1 : 0,
		errorReason: row.errorReason as TurnErrorReason | null,
		executorGeneration: row.executorGeneration,
		executorRef: row.executorRef,
		usageJson: row.usageJson,
		rev: row.rev,
		createdAt: row.createdAt,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
	};
}

function toEntry(row: SessionEntryRow): SessionEntryRecord {
	return {
		sessionId: row.sessionId,
		seq: row.seq,
		turnId: row.turnId,
		role: row.role as EntryRole,
		kind: row.kind as EntryKind,
		partial: row.partial === 1,
		payloadJson: row.payloadJson,
		rev: row.rev,
		execKey: row.execKey,
		requestId: row.requestId,
		executorRef: row.executorRef,
		createdAt: row.createdAt,
	};
}

export function insertSession(ctx: EffectContext, tx: TxScope, record: SessionRecord): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(session)
		.values({
			id: record.id,
			projectId: record.projectId,
			cwd: record.cwd,
			title: record.title,
			modelRef: record.modelRef,
			thinkingLevel: record.thinkingLevel,
			permissionMode: record.permissionMode,
			status: record.status,
			executorRef: record.executorRef,
			executorState: record.executorState,
			forkedFromSessionId: record.forkedFromSessionId,
			forkedAtSeq: record.forkedAtSeq,
			rev: record.rev,
			lastActiveAt: record.lastActiveAt,
			createdAt: record.createdAt,
			closedAt: record.closedAt,
			worktreeProvider: record.worktreeProvider,
			worktreePath: record.worktreePath,
			worktreeLabel: record.worktreeLabel,
			worktreeLeaseId: record.worktreeLeaseId,
			worktreeLeaseHolder: record.worktreeLeaseHolder,
			worktreeRootIdentity: record.worktreeRootIdentity,
			worktreeGitDir: record.worktreeGitDir,
			worktreeCommonDir: record.worktreeCommonDir,
			worktreeBaseSha: record.worktreeBaseSha,
			worktreeIgnoredManifest: record.worktreeIgnoredManifest,
			worktreeState: record.worktreeState,
			worktreeReason: record.worktreeReason,
			handoffTurnId: record.handoffTurnId,
			handoffRequestId: record.handoffRequestId,
			handoffRequestedAt: record.handoffRequestedAt,
			settledAt: record.settledAt,
		})
		.run();
}

export function updateSession(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	patch: SessionPatch,
): number {
	assertEffectContextOpen(ctx);
	const values: Record<string, unknown> = {};
	if (patch.title !== undefined) values.title = patch.title;
	if (patch.modelRef !== undefined) values.modelRef = patch.modelRef;
	if (patch.thinkingLevel !== undefined) values.thinkingLevel = patch.thinkingLevel;
	if (patch.permissionMode !== undefined) values.permissionMode = patch.permissionMode;
	if (patch.status !== undefined) values.status = patch.status;
	if (patch.executorRef !== undefined) values.executorRef = patch.executorRef;
	if (patch.executorState !== undefined) values.executorState = patch.executorState;
	if (patch.forkedFromSessionId !== undefined) values.forkedFromSessionId = patch.forkedFromSessionId;
	if (patch.forkedAtSeq !== undefined) values.forkedAtSeq = patch.forkedAtSeq;
	if (patch.closedAt !== undefined) values.closedAt = patch.closedAt;
	if (patch.worktreeProvider !== undefined) values.worktreeProvider = patch.worktreeProvider;
	if (patch.worktreePath !== undefined) values.worktreePath = patch.worktreePath;
	if (patch.worktreeLabel !== undefined) values.worktreeLabel = patch.worktreeLabel;
	if (patch.worktreeLeaseId !== undefined) values.worktreeLeaseId = patch.worktreeLeaseId;
	if (patch.worktreeLeaseHolder !== undefined) values.worktreeLeaseHolder = patch.worktreeLeaseHolder;
	if (patch.worktreeRootIdentity !== undefined) values.worktreeRootIdentity = patch.worktreeRootIdentity;
	if (patch.worktreeGitDir !== undefined) values.worktreeGitDir = patch.worktreeGitDir;
	if (patch.worktreeCommonDir !== undefined) values.worktreeCommonDir = patch.worktreeCommonDir;
	if (patch.worktreeBaseSha !== undefined) values.worktreeBaseSha = patch.worktreeBaseSha;
	if (patch.worktreeIgnoredManifest !== undefined) values.worktreeIgnoredManifest = patch.worktreeIgnoredManifest;
	if (patch.worktreeState !== undefined) values.worktreeState = patch.worktreeState;
	if (patch.worktreeReason !== undefined) values.worktreeReason = patch.worktreeReason;
	if (patch.handoffTurnId !== undefined) values.handoffTurnId = patch.handoffTurnId;
	if (patch.handoffRequestId !== undefined) values.handoffRequestId = patch.handoffRequestId;
	if (patch.handoffRequestedAt !== undefined) values.handoffRequestedAt = patch.handoffRequestedAt;
	if (patch.settledAt !== undefined) values.settledAt = patch.settledAt;
	if (Object.keys(values).length === 0) {
		return 0;
	}
	const result = tx.db.update(session).set(values).where(eq(session.id, id)).run();
	return changesOf(result);
}

export function bumpSessionRev(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	at: string,
	minRev = 0,
): number {
	assertEffectContextOpen(ctx);
	const row = tx.db
		.update(session)
		.set({ rev: sql`MAX(rev, ${minRev}) + 1`, lastActiveAt: at })
		.where(eq(session.id, sessionId))
		.returning({ rev: session.rev })
		.get();
	return row?.rev ?? 0;
}

export function bumpSessionRevQuiet(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	minRev = 0,
): number {
	assertEffectContextOpen(ctx);
	const row = tx.db
		.update(session)
		.set({ rev: sql`MAX(rev, ${minRev}) + 1` })
		.where(eq(session.id, sessionId))
		.returning({ rev: session.rev })
		.get();
	return row?.rev ?? 0;
}

export function compareAndSetWorktreeState(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	input: {
		readonly fromStates: readonly WorktreeState[];
		readonly toState: WorktreeState;
		readonly reason?: string | null;
		readonly requireClosed?: boolean;
	},
): number {
	assertEffectContextOpen(ctx);
	const conditions = [
		eq(session.id, id),
		inArray(session.worktreeState, [...input.fromStates]),
	];
	if (input.requireClosed === true) {
		conditions.push(eq(session.status, "closed"));
	}
	const values: Record<string, unknown> = { worktreeState: input.toState };
	if (input.reason !== undefined) values.worktreeReason = input.reason;
	const result = tx.db
		.update(session)
		.set(values)
		.where(and(...conditions))
		.run();
	return changesOf(result);
}

export function claimHandoffMarker(
	ctx: EffectContext,
	tx: TxScope,
	input: {
		readonly sessionId: string;
		readonly turnId: string;
		readonly requestId: string;
		readonly requestedAt: string;
	},
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(session)
		.set({
			handoffTurnId: input.turnId,
			handoffRequestId: input.requestId,
			handoffRequestedAt: input.requestedAt,
		})
		.where(
			and(
				eq(session.id, input.sessionId),
				eq(session.status, "open"),
				sql`handoff_turn_id IS NULL`,
			),
		)
		.run();
	return changesOf(result);
}

export function closeSessionForHandoff(
	ctx: EffectContext,
	tx: TxScope,
	input: {
		readonly sessionId: string;
		readonly turnId: string;
		readonly createdAt: string;
		readonly leaseId: string | null;
	},
): number {
	assertEffectContextOpen(ctx);
	const conditions = [
		eq(session.id, input.sessionId),
		eq(session.status, "open"),
		eq(session.handoffTurnId, input.turnId),
	];
	if (input.leaseId !== null) {
		conditions.push(eq(session.worktreeState, "leased"));
		conditions.push(eq(session.worktreeLeaseId, input.leaseId));
	}
	const result = tx.db
		.update(session)
		.set({
			status: "closed",
			closedAt: input.createdAt,
			worktreeState: "released",
			worktreeReason: "handed_off",
			handoffTurnId: null,
		})
		.where(and(...conditions))
		.run();
	return changesOf(result);
}

export function clearHandoffMarker(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	expectedTurnId: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(session)
		.set({
			handoffTurnId: null,
			handoffRequestId: null,
			handoffRequestedAt: null,
		})
		.where(
			and(
				eq(session.id, sessionId),
				eq(session.handoffTurnId, expectedTurnId),
			),
		)
		.run();
	return changesOf(result);
}

export function countEntriesForTurnKind(
	tx: TxScope,
	sessionId: string,
	turnId: string,
	kind: EntryKind,
): number {
	const row = tx.db
		.select({ count: sql<number>`COUNT(*)` })
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.turnId, turnId),
				eq(sessionEntry.kind, kind),
			),
		)
		.get();
	return row?.count ?? 0;
}

export function findLatestEntryAt(tx: TxScope, sessionId: string): string | null {
	const row = tx.db
		.select({ createdAt: sql<string>`MAX(created_at)` })
		.from(sessionEntry)
		.where(eq(sessionEntry.sessionId, sessionId))
		.get();
	return row?.createdAt ?? null;
}

export function insertTurn(ctx: EffectContext, tx: TxScope, record: SessionTurnRecord): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(sessionTurn)
		.values({
			id: record.id,
			sessionId: record.sessionId,
			status: record.status,
			modelRef: record.modelRef,
			thinkingLevel: record.thinkingLevel,
			providerCalls: record.providerCalls,
			errorReason: record.errorReason,
			executorGeneration: record.executorGeneration,
			executorRef: record.executorRef,
			usageJson: record.usageJson,
			rev: record.rev,
			createdAt: record.createdAt,
			startedAt: record.startedAt,
			finishedAt: record.finishedAt,
		})
		.run();
}

export function updateTurn(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	patch: TurnPatch,
): number {
	assertEffectContextOpen(ctx);
	const values: Record<string, unknown> = {};
	if (patch.status !== undefined) values.status = patch.status;
	if (patch.providerCalls !== undefined) values.providerCalls = patch.providerCalls;
	if (patch.errorReason !== undefined) values.errorReason = patch.errorReason;
	if (patch.executorGeneration !== undefined) values.executorGeneration = patch.executorGeneration;
	if (patch.executorRef !== undefined) values.executorRef = patch.executorRef;
	if (patch.usageJson !== undefined) values.usageJson = patch.usageJson;
	if (patch.rev !== undefined) values.rev = patch.rev;
	if (patch.startedAt !== undefined) values.startedAt = patch.startedAt;
	if (patch.finishedAt !== undefined) values.finishedAt = patch.finishedAt;
	if (Object.keys(values).length === 0) {
		return 0;
	}
	const result = tx.db.update(sessionTurn).set(values).where(eq(sessionTurn.id, id)).run();
	return changesOf(result);
}

export function maxEntrySeq(tx: TxScope, sessionId: string): number {
	const row = tx.db
		.select({ seq: sql<number>`MAX(seq)` })
		.from(sessionEntry)
		.where(eq(sessionEntry.sessionId, sessionId))
		.get();
	return row?.seq ?? 0;
}

export function appendSessionEntry(
	ctx: EffectContext,
	tx: TxScope,
	input: NewSessionEntry,
): AppendEntryResult {
	assertEffectContextOpen(ctx);
	const seq = maxEntrySeq(tx, input.sessionId) + 1;
	const rev = bumpSessionRev(ctx, tx, input.sessionId, input.createdAt, input.minRev ?? 0);
	const record: SessionEntryRecord = {
		sessionId: input.sessionId,
		seq,
		turnId: input.turnId,
		role: input.role,
		kind: input.kind,
		partial: input.partial,
		payloadJson: input.payloadJson,
		rev,
		execKey: input.execKey ?? null,
		requestId: input.requestId ?? null,
		executorRef: input.executorRef ?? null,
		createdAt: input.createdAt,
	};
	tx.db
		.insert(sessionEntry)
		.values({
			sessionId: record.sessionId,
			seq: record.seq,
			turnId: record.turnId,
			role: record.role,
			kind: record.kind,
			partial: record.partial ? 1 : 0,
			payloadJson: record.payloadJson,
			rev: record.rev,
			execKey: record.execKey,
			requestId: record.requestId,
			executorRef: record.executorRef,
			createdAt: record.createdAt,
		})
		.run();
	return { entry: record, sessionRev: rev };
}

export function insertEntryAtSeq(
	ctx: EffectContext,
	tx: TxScope,
	record: SessionEntryRecord,
): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(sessionEntry)
		.values({
			sessionId: record.sessionId,
			seq: record.seq,
			turnId: record.turnId,
			role: record.role,
			kind: record.kind,
			partial: record.partial ? 1 : 0,
			payloadJson: record.payloadJson,
			rev: record.rev,
			execKey: record.execKey,
			requestId: record.requestId,
			executorRef: record.executorRef,
			createdAt: record.createdAt,
		})
		.run();
}

export function linkUserEntryExecutorRef(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	execKey: string,
	executorRef: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(sessionEntry)
		.set({ executorRef })
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.execKey, execKey),
				sql`executor_ref IS NULL`,
			),
		)
		.run();
	return changesOf(result);
}

export function linkPartialEntryExecutorRef(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	turnId: string,
	executorRef: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(sessionEntry)
		.set({ executorRef })
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.turnId, turnId),
				eq(sessionEntry.kind, "interrupt"),
				sql`partial = 1 AND executor_ref IS NULL`,
			),
		)
		.run();
	return changesOf(result);
}

export function findSessionById(tx: TxScope, id: string): SessionRecord | null {
	const row = tx.db.select().from(session).where(eq(session.id, id)).get();
	return row === undefined ? null : toSession(row);
}

export function findSessionByExecutorRef(
	tx: TxScope,
	executorRef: string,
): SessionRecord | null {
	const row = tx.db
		.select()
		.from(session)
		.where(eq(session.executorRef, executorRef))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.limit(1)
		.get();
	return row === undefined ? null : toSession(row);
}

export function listSessions(tx: TxScope): readonly SessionRecord[] {
	const rows = tx.db
		.select()
		.from(session)
		.orderBy(sql`last_active_at DESC`, sql`id ASC`)
		.all();
	return rows.map(toSession);
}

export function findTurnById(tx: TxScope, id: string): SessionTurnRecord | null {
	const row = tx.db.select().from(sessionTurn).where(eq(sessionTurn.id, id)).get();
	return row === undefined ? null : toTurn(row);
}

export function listTurns(tx: TxScope, sessionId: string): readonly SessionTurnRecord[] {
	const rows = tx.db
		.select()
		.from(sessionTurn)
		.where(eq(sessionTurn.sessionId, sessionId))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toTurn);
}

export function findActiveTurn(tx: TxScope, sessionId: string): SessionTurnRecord | null {
	const row = tx.db
		.select()
		.from(sessionTurn)
		.where(
			and(
				eq(sessionTurn.sessionId, sessionId),
				sql`status IN ('running','recovering')`,
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.get();
	return row === undefined ? null : toTurn(row);
}

export function listQueuedTurns(tx: TxScope, sessionId: string): readonly SessionTurnRecord[] {
	const rows = tx.db
		.select()
		.from(sessionTurn)
		.where(and(eq(sessionTurn.sessionId, sessionId), eq(sessionTurn.status, "queued")))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toTurn);
}

export function findEntryBySeq(
	tx: TxScope,
	sessionId: string,
	seq: number,
): SessionEntryRecord | null {
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(and(eq(sessionEntry.sessionId, sessionId), eq(sessionEntry.seq, seq)))
		.get();
	return row === undefined ? null : toEntry(row);
}

export function nextEntryAfter(
	tx: TxScope,
	sessionId: string,
	afterSeq: number,
	maxSeq?: number,
): SessionEntryRecord | null {
	const rows = tx.db
		.select()
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				sql`seq > ${afterSeq}`,
				maxSeq === undefined ? sql`1 = 1` : sql`seq <= ${maxSeq}`,
			),
		)
		.orderBy(sql`seq ASC`)
		.limit(1)
		.all();
	return rows[0] === undefined ? null : toEntry(rows[0]);
}

export function listEntriesAfter(
	tx: TxScope,
	sessionId: string,
	afterSeq: number,
	maxSeq?: number,
): readonly SessionEntryRecord[] {
	const rows = tx.db
		.select()
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				sql`seq > ${afterSeq}`,
				maxSeq === undefined ? sql`1 = 1` : sql`seq <= ${maxSeq}`,
			),
		)
		.orderBy(sql`seq ASC`)
		.all();
	return rows.map(toEntry);
}

export function listAllEntries(tx: TxScope, sessionId: string): readonly SessionEntryRecord[] {
	const rows = tx.db
		.select()
		.from(sessionEntry)
		.where(eq(sessionEntry.sessionId, sessionId))
		.orderBy(sql`seq ASC`)
		.all();
	return rows.map(toEntry);
}

export function findEntryByExecutorRef(
	tx: TxScope,
	sessionId: string,
	executorRef: string,
): SessionEntryRecord | null {
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(
			and(eq(sessionEntry.sessionId, sessionId), eq(sessionEntry.executorRef, executorRef)),
		)
		.get();
	return row === undefined ? null : toEntry(row);
}

export function findEntryByExecKey(tx: TxScope, execKey: string): SessionEntryRecord | null {
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(eq(sessionEntry.execKey, execKey))
		.get();
	return row === undefined ? null : toEntry(row);
}

export function findEntryByRequestId(
	tx: TxScope,
	sessionId: string,
	requestId: string,
): SessionEntryRecord | null {
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.requestId, requestId),
			),
		)
		.get();
	return row === undefined ? null : toEntry(row);
}

export function findFirstUserEntryForTurn(
	tx: TxScope,
	sessionId: string,
	turnId: string,
): SessionEntryRecord | null {
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.turnId, turnId),
				eq(sessionEntry.role, "user"),
			),
		)
		.orderBy(sql`seq ASC`)
		.limit(1)
		.get();
	return row === undefined ? null : toEntry(row);
}

export function countUserEntriesInTurnBefore(
	tx: TxScope,
	sessionId: string,
	turnId: string,
	seq: number,
): number {
	const row = tx.db
		.select({ count: sql<number>`COUNT(*)` })
		.from(sessionEntry)
		.where(
			and(
				eq(sessionEntry.sessionId, sessionId),
				eq(sessionEntry.turnId, turnId),
				eq(sessionEntry.role, "user"),
				sql`seq < ${seq}`,
			),
		)
		.get();
	return row?.count ?? 0;
}

export function findLatestEntryForTurn(
	tx: TxScope,
	sessionId: string,
	turnId: string,
	role?: EntryRole,
	kind?: EntryKind,
): SessionEntryRecord | null {
	const conditions = [
		eq(sessionEntry.sessionId, sessionId),
		eq(sessionEntry.turnId, turnId),
	];
	if (role !== undefined) conditions.push(eq(sessionEntry.role, role));
	if (kind !== undefined) conditions.push(eq(sessionEntry.kind, kind));
	const row = tx.db
		.select()
		.from(sessionEntry)
		.where(and(...conditions))
		.orderBy(sql`seq DESC`)
		.limit(1)
		.get();
	return row === undefined ? null : toEntry(row);
}

export function listTurnsByStatus(
	tx: TxScope,
	statuses: readonly TurnStatus[],
): readonly SessionTurnRecord[] {
	if (statuses.length === 0) {
		return [];
	}
	const rows = tx.db
		.select()
		.from(sessionTurn)
		.where(inArray(sessionTurn.status, [...statuses]))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toTurn);
}

export function countActiveSessionRows(tx: TxScope): number {
	const rows = tx.db
		.select({ sessionId: sessionTurn.sessionId })
		.from(sessionTurn)
		.where(sql`status IN ('queued','running','recovering')`)
		.all();
	return new Set(rows.map((row) => row.sessionId)).size;
}
