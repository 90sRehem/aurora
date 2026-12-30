import { and, asc, eq } from "drizzle-orm";
import { assertEffectContextOpen, type EffectContext, type EffectOrigin } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { changesOf } from "./grants";
import { effectAudit, type EffectAuditRow } from "./schema";

export type AuditOutcome = "refused" | "reserved" | "completed" | "failed" | "unknown";

export type AuditInsert = {
	readonly operationId: string;
	readonly origin: EffectOrigin;
	readonly action: string;
	readonly target: string;
	readonly grantId: string | null;
	readonly outcome: AuditOutcome;
	readonly reason: string | null;
	readonly createdAt: string;
	readonly settledAt: string | null;
};

export type EffectAuditRecord = AuditInsert;

export function insertAuditRow(ctx: EffectContext, tx: TxScope, row: AuditInsert): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(effectAudit)
		.values({
			operationId: row.operationId,
			origin: row.origin,
			action: row.action,
			target: row.target,
			grantId: row.grantId,
			outcome: row.outcome,
			reason: row.reason,
			createdAt: row.createdAt,
			settledAt: row.settledAt,
		})
		.run();
}

export function updateAuditRow(
	ctx: EffectContext,
	tx: TxScope,
	operationId: string,
	outcome: AuditOutcome,
	reason: string | null,
	settledAt: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(effectAudit)
		.set({ outcome, reason, settledAt })
		.where(eq(effectAudit.operationId, operationId))
		.run();
	return changesOf(result);
}

export function markReservedUnknown(
	ctx: EffectContext,
	tx: TxScope,
	reason: string,
	settledAt: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(effectAudit)
		.set({ outcome: "unknown", reason, settledAt })
		.where(eq(effectAudit.outcome, "reserved"))
		.run();
	return changesOf(result);
}

export function settleReservedAuditRow(
	ctx: EffectContext,
	tx: TxScope,
	operationId: string,
	outcome: AuditOutcome,
	reason: string | null,
	settledAt: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(effectAudit)
		.set({ outcome, reason, settledAt })
		.where(and(eq(effectAudit.operationId, operationId), eq(effectAudit.outcome, "reserved")))
		.run();
	return changesOf(result);
}

export function findAuditRow(tx: TxScope, operationId: string): EffectAuditRecord | null {
	const row = tx.db
		.select()
		.from(effectAudit)
		.where(eq(effectAudit.operationId, operationId))
		.get();
	return row === undefined ? null : toRecord(row);
}

export function listAuditRows(tx: TxScope): readonly EffectAuditRecord[] {
	return tx.db
		.select()
		.from(effectAudit)
		.orderBy(asc(effectAudit.createdAt), asc(effectAudit.operationId))
		.all()
		.map(toRecord);
}

export function listAuditRowsByOutcome(tx: TxScope, outcome: AuditOutcome): readonly EffectAuditRecord[] {
	return tx.db
		.select()
		.from(effectAudit)
		.where(eq(effectAudit.outcome, outcome))
		.orderBy(asc(effectAudit.createdAt), asc(effectAudit.operationId))
		.all()
		.map(toRecord);
}

function toRecord(row: EffectAuditRow): EffectAuditRecord {
	return {
		operationId: row.operationId,
		origin: row.origin,
		action: row.action,
		target: row.target,
		grantId: row.grantId,
		outcome: row.outcome,
		reason: row.reason,
		createdAt: row.createdAt,
		settledAt: row.settledAt,
	};
}
