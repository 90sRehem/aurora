import { and, eq, ne, sql } from "drizzle-orm";
import { assertEffectContextOpen, type EffectContext } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { approvalRequest, type ApprovalRequestRow } from "./schema";

export type ApprovalKind = "tool_permission" | "factory_gate" | "merge_authorization";
export type ApprovalSourceType = "session" | "factory_run";
export type ApprovalStatus = "pending" | "approved" | "denied" | "replied" | "expired";
export type ApprovalResolutionAction = "approve" | "deny" | "reply";
export type ApprovalDeliveryState = "none" | "pending" | "delivered" | "failed";

export type ApprovalRecord = {
	readonly id: string;
	readonly kind: ApprovalKind;
	readonly sourceType: ApprovalSourceType;
	readonly sourceId: string;
	readonly sourceTurnId: string | null;
	readonly title: string;
	readonly prompt: string;
	readonly optionsJson: string | null;
	readonly contextJson: string;
	readonly actionDigest: string | null;
	readonly inspectable: boolean;
	readonly executorGeneration: string | null;
	readonly executorConversationRef: string | null;
	readonly executorTaskRef: string | null;
	readonly gateKey: string | null;
	readonly status: ApprovalStatus;
	readonly resolutionAction: ApprovalResolutionAction | null;
	readonly resolutionNote: string | null;
	readonly resolutionGrantId: string | null;
	readonly deliveryState: ApprovalDeliveryState;
	readonly deliveryAttempts: number;
	readonly rev: number;
	readonly resolvedAt: string | null;
	readonly createdAt: string;
};

export type ApprovalPatch = Partial<{
	readonly status: ApprovalStatus;
	readonly resolutionAction: ApprovalResolutionAction | null;
	readonly resolutionNote: string | null;
	readonly resolutionGrantId: string | null;
	readonly deliveryState: ApprovalDeliveryState;
	readonly deliveryAttempts: number;
	readonly rev: number;
	readonly resolvedAt: string | null;
}>;

function changesOf(result: unknown): number {
	if (typeof result === "object" && result !== null && "changes" in result) {
		const changes = (result as { changes?: unknown }).changes;
		return typeof changes === "number" ? changes : 0;
	}
	return 0;
}

function toRecord(row: ApprovalRequestRow): ApprovalRecord {
	return {
		id: row.id,
		kind: row.kind as ApprovalKind,
		sourceType: row.sourceType as ApprovalSourceType,
		sourceId: row.sourceId,
		sourceTurnId: row.sourceTurnId,
		title: row.title,
		prompt: row.prompt,
		optionsJson: row.optionsJson,
		contextJson: row.contextJson,
		actionDigest: row.actionDigest,
		inspectable: row.inspectable === 1,
		executorGeneration: row.executorGeneration,
		executorConversationRef: row.executorConversationRef,
		executorTaskRef: row.executorTaskRef,
		gateKey: row.gateKey,
		status: row.status as ApprovalStatus,
		resolutionAction: row.resolutionAction as ApprovalResolutionAction | null,
		resolutionNote: row.resolutionNote,
		resolutionGrantId: row.resolutionGrantId,
		deliveryState: row.deliveryState as ApprovalDeliveryState,
		deliveryAttempts: row.deliveryAttempts,
		rev: row.rev,
		resolvedAt: row.resolvedAt,
		createdAt: row.createdAt,
	};
}

function patchValues(patch: ApprovalPatch): Record<string, unknown> {
	const values: Record<string, unknown> = {};
	if (patch.status !== undefined) values.status = patch.status;
	if (patch.resolutionAction !== undefined) values.resolutionAction = patch.resolutionAction;
	if (patch.resolutionNote !== undefined) values.resolutionNote = patch.resolutionNote;
	if (patch.resolutionGrantId !== undefined) values.resolutionGrantId = patch.resolutionGrantId;
	if (patch.deliveryState !== undefined) values.deliveryState = patch.deliveryState;
	if (patch.deliveryAttempts !== undefined) values.deliveryAttempts = patch.deliveryAttempts;
	if (patch.rev !== undefined) values.rev = patch.rev;
	if (patch.resolvedAt !== undefined) values.resolvedAt = patch.resolvedAt;
	return values;
}

export function insertApproval(ctx: EffectContext, tx: TxScope, record: ApprovalRecord): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(approvalRequest)
		.values({
			id: record.id,
			kind: record.kind,
			sourceType: record.sourceType,
			sourceId: record.sourceId,
			sourceTurnId: record.sourceTurnId,
			title: record.title,
			prompt: record.prompt,
			optionsJson: record.optionsJson,
			contextJson: record.contextJson,
			actionDigest: record.actionDigest,
			inspectable: record.inspectable ? 1 : 0,
			executorGeneration: record.executorGeneration,
			executorConversationRef: record.executorConversationRef,
			executorTaskRef: record.executorTaskRef,
			gateKey: record.gateKey,
			status: record.status,
			resolutionAction: record.resolutionAction,
			resolutionNote: record.resolutionNote,
			resolutionGrantId: record.resolutionGrantId,
			deliveryState: record.deliveryState,
			deliveryAttempts: record.deliveryAttempts,
			rev: record.rev,
			resolvedAt: record.resolvedAt,
			createdAt: record.createdAt,
		})
		.run();
}

export function updateApproval(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	patch: ApprovalPatch,
): number {
	assertEffectContextOpen(ctx);
	const values = patchValues(patch);
	if (Object.keys(values).length === 0) {
		return 0;
	}
	const result = tx.db
		.update(approvalRequest)
		.set(values)
		.where(eq(approvalRequest.id, id))
		.run();
	return changesOf(result);
}

export function resolveApprovalConditional(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	patch: ApprovalPatch,
): boolean {
	assertEffectContextOpen(ctx);
	const values = patchValues(patch);
	if (Object.keys(values).length === 0) {
		return false;
	}
	const result = tx.db
		.update(approvalRequest)
		.set(values)
		.where(and(eq(approvalRequest.id, id), eq(approvalRequest.status, "pending")))
		.run();
	return changesOf(result) === 1;
}

export function findApprovalById(tx: TxScope, id: string): ApprovalRecord | null {
	const row = tx.db.select().from(approvalRequest).where(eq(approvalRequest.id, id)).get();
	return row === undefined ? null : toRecord(row);
}

export function listPendingApprovals(tx: TxScope): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(eq(approvalRequest.status, "pending"))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listRecentResolvedApprovals(tx: TxScope, limit = 50): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(ne(approvalRequest.status, "pending"))
		.orderBy(sql`resolved_at DESC`, sql`id ASC`)
		.limit(limit)
		.all();
	return rows.map(toRecord);
}

export function currentApprovalRev(tx: TxScope): number {
	const row = tx.db
		.select({ rev: sql<number>`MAX(rev)` })
		.from(approvalRequest)
		.get();
	return row?.rev ?? 0;
}

export function nextApprovalRev(tx: TxScope): number {
	return currentApprovalRev(tx) + 1;
}

export function countPendingApprovals(tx: TxScope): number {
	const row = tx.db
		.select({ count: sql<number>`COUNT(*)` })
		.from(approvalRequest)
		.where(eq(approvalRequest.status, "pending"))
		.get();
	return row?.count ?? 0;
}

export function listPendingApprovalsByTurn(tx: TxScope, turnId: string): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(
			and(
				eq(approvalRequest.status, "pending"),
				eq(approvalRequest.sourceTurnId, turnId),
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listApprovalsByTurn(tx: TxScope, turnId: string): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(eq(approvalRequest.sourceTurnId, turnId))
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listPendingApprovalsBySource(
	tx: TxScope,
	sourceType: ApprovalSourceType,
	sourceId: string,
): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(
			and(
				eq(approvalRequest.status, "pending"),
				eq(approvalRequest.sourceType, sourceType),
				eq(approvalRequest.sourceId, sourceId),
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listApprovalsBySource(
	tx: TxScope,
	sourceType: ApprovalSourceType,
	sourceId: string,
): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(
			and(
				eq(approvalRequest.sourceType, sourceType),
				eq(approvalRequest.sourceId, sourceId),
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listApprovedPendingDeliveryApprovals(tx: TxScope): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(
			and(
				eq(approvalRequest.status, "approved"),
				eq(approvalRequest.deliveryState, "pending"),
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}

export function listAllPendingToolPermissions(tx: TxScope): readonly ApprovalRecord[] {
	const rows = tx.db
		.select()
		.from(approvalRequest)
		.where(
			and(
				eq(approvalRequest.status, "pending"),
				eq(approvalRequest.kind, "tool_permission"),
			),
		)
		.orderBy(sql`created_at ASC`, sql`id ASC`)
		.all();
	return rows.map(toRecord);
}
