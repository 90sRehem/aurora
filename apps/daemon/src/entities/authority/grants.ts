import { sql } from "drizzle-orm";
import { assertEffectContextOpen, type EffectContext } from "../../shared/effect-context";
import type { TxScope } from "../../shared/store";
import { authGrant, grantRequest, type AuthGrantRow, type GrantRequestRow } from "./schema";

export function changesOf(result: unknown): number {
	if (typeof result === "object" && result !== null && "changes" in result) {
		const changes = (result as { changes?: unknown }).changes;
		return typeof changes === "number" ? changes : 0;
	}
	return 0;
}

export type GrantScope = "once" | "session" | "always";
export type GrantCapability = "read" | "edit" | "shell" | "delivery" | "merge";

export type AuthGrant = {
	readonly id: string;
	readonly scope: GrantScope;
	readonly capability: GrantCapability;
	readonly projectId: string | null;
	readonly sessionId: string | null;
	readonly spentAt: string | null;
	readonly revokedAt: string | null;
	readonly createdAt: string;
};

export type GrantRequestRecord = {
	readonly requestId: string;
	readonly requestHash: string;
	readonly grantId: string;
	readonly createdAt: string;
};

export type GrantMatchQuery = {
	readonly capability: GrantCapability;
	readonly projectId: string | null;
	readonly sessionId: string | null;
};

export type LiveAlwaysQuery = {
	readonly capability: GrantCapability;
	readonly projectId: string;
	readonly sessionId: string | null;
};

function toGrant(row: AuthGrantRow): AuthGrant {
	return {
		id: row.id,
		scope: row.scope,
		capability: row.capability,
		projectId: row.projectId,
		sessionId: row.sessionId,
		spentAt: row.spentAt,
		revokedAt: row.revokedAt,
		createdAt: row.createdAt,
	};
}

function toRequest(row: GrantRequestRow): GrantRequestRecord {
	return {
		requestId: row.requestId,
		requestHash: row.requestHash,
		grantId: row.grantId,
		createdAt: row.createdAt,
	};
}

export function insertGrant(ctx: EffectContext, tx: TxScope, grant: AuthGrant): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(authGrant)
		.values({
			id: grant.id,
			scope: grant.scope,
			capability: grant.capability,
			projectId: grant.projectId,
			sessionId: grant.sessionId,
			spentAt: grant.spentAt,
			revokedAt: grant.revokedAt,
			createdAt: grant.createdAt,
		})
		.run();
}

export function insertGrantRequest(
	ctx: EffectContext,
	tx: TxScope,
	request: GrantRequestRecord,
): void {
	assertEffectContextOpen(ctx);
	tx.db
		.insert(grantRequest)
		.values({
			requestId: request.requestId,
			requestHash: request.requestHash,
			grantId: request.grantId,
			createdAt: request.createdAt,
		})
		.run();
}

export function findGrantById(tx: TxScope, id: string): AuthGrant | null {
	const row = tx.db.select().from(authGrant).where(sql`id = ${id}`).get();
	return row === undefined ? null : toGrant(row);
}

export function findGrantRequest(tx: TxScope, requestId: string): GrantRequestRecord | null {
	const row = tx.db
		.select()
		.from(grantRequest)
		.where(sql`request_id = ${requestId}`)
		.get();
	return row === undefined ? null : toRequest(row);
}

export function findLiveAlwaysGrant(tx: TxScope, query: LiveAlwaysQuery): AuthGrant | null {
	const row = tx.db
		.select()
		.from(authGrant)
		.where(
			sql`scope = 'always' AND capability = ${query.capability} AND project_id = ${query.projectId} AND session_id IS ${query.sessionId} AND revoked_at IS NULL AND spent_at IS NULL`,
		)
		.orderBy(sql`created_at ASC, id ASC`)
		.get();
	return row === undefined ? null : toGrant(row);
}

export function listCandidateGrants(tx: TxScope, query: GrantMatchQuery): readonly AuthGrant[] {
	const rows = tx.db
		.select()
		.from(authGrant)
		.where(
			sql`capability = ${query.capability} AND project_id IS ${query.projectId} AND (session_id IS NULL OR session_id = ${query.sessionId}) AND revoked_at IS NULL`,
		)
		.all();
	return rows.map(toGrant);
}

export function markGrantSpent(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	spentAt: string,
): boolean {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(authGrant)
		.set({ spentAt })
		.where(sql`id = ${id} AND spent_at IS NULL AND revoked_at IS NULL`)
		.run();
	return changesOf(result) === 1;
}

export function revokeGrantLive(
	ctx: EffectContext,
	tx: TxScope,
	id: string,
	revokedAt: string,
): boolean {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(authGrant)
		.set({ revokedAt })
		.where(sql`id = ${id} AND revoked_at IS NULL AND spent_at IS NULL`)
		.run();
	return changesOf(result) === 1;
}

export function revokeSessionGrants(
	ctx: EffectContext,
	tx: TxScope,
	sessionId: string,
	revokedAt: string,
): number {
	assertEffectContextOpen(ctx);
	const result = tx.db
		.update(authGrant)
		.set({ revokedAt })
		.where(sql`session_id = ${sessionId} AND revoked_at IS NULL AND spent_at IS NULL`)
		.run();
	return changesOf(result);
}
