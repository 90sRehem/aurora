import { sqliteTable, text } from "drizzle-orm/sqlite-core";

export const authGrant = sqliteTable("auth_grant", {
	id: text("id").primaryKey(),
	scope: text("scope").$type<"once" | "session" | "always">().notNull(),
	capability: text("capability")
		.$type<"read" | "edit" | "shell" | "delivery" | "merge">()
		.notNull(),
	projectId: text("project_id"),
	sessionId: text("session_id"),
	spentAt: text("spent_at"),
	revokedAt: text("revoked_at"),
	createdAt: text("created_at").notNull(),
	provenance: text("provenance")
		.$type<"manual" | "session_default" | "approval" | "auto_mode">()
		.notNull(),
	orphanSessionRef: text("orphan_session_ref"),
	boundTarget: text("bound_target"),
	boundApprovalId: text("bound_approval_id"),
});

export const grantRequest = sqliteTable("grant_request", {
	requestId: text("request_id").primaryKey(),
	requestHash: text("request_hash").notNull(),
	grantId: text("grant_id").notNull(),
	createdAt: text("created_at").notNull(),
});

export const effectAudit = sqliteTable("effect_audit", {
	operationId: text("operation_id").primaryKey(),
	origin: text("origin")
		.$type<"session" | "factory_run" | "operator" | "system">()
		.notNull(),
	action: text("action").notNull(),
	target: text("target").notNull(),
	grantId: text("grant_id"),
	outcome: text("outcome")
		.$type<"refused" | "reserved" | "completed" | "failed" | "unknown">()
		.notNull(),
	reason: text("reason"),
	createdAt: text("created_at").notNull(),
	settledAt: text("settled_at"),
});

export type AuthGrantRow = typeof authGrant.$inferSelect;
export type GrantRequestRow = typeof grantRequest.$inferSelect;
export type EffectAuditRow = typeof effectAudit.$inferSelect;
