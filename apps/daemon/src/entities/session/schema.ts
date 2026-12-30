import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const session = sqliteTable("session", {
	id: text("id").primaryKey(),
	projectId: text("project_id"),
	cwd: text("cwd").notNull(),
	title: text("title").notNull(),
	modelRef: text("model_ref").notNull(),
	thinkingLevel: text("thinking_level").notNull(),
	permissionMode: text("permission_mode").notNull(),
	status: text("status").notNull(),
	executorRef: text("executor_ref"),
	executorState: text("executor_state").notNull(),
	forkedFromSessionId: text("forked_from_session_id"),
	forkedAtSeq: integer("forked_at_seq"),
	rev: integer("rev").notNull(),
	lastActiveAt: text("last_active_at").notNull(),
	createdAt: text("created_at").notNull(),
	closedAt: text("closed_at"),
	worktreeProvider: text("worktree_provider"),
	worktreePath: text("worktree_path"),
	worktreeLabel: text("worktree_label"),
	worktreeLeaseId: text("worktree_lease_id"),
	worktreeLeaseHolder: text("worktree_lease_holder"),
	worktreeRootIdentity: text("worktree_root_identity"),
	worktreeGitDir: text("worktree_git_dir"),
	worktreeCommonDir: text("worktree_common_dir"),
	worktreeBaseSha: text("worktree_base_sha"),
	worktreeIgnoredManifest: text("worktree_ignored_manifest"),
	worktreeState: text("worktree_state"),
	worktreeReason: text("worktree_reason"),
	handoffTurnId: text("handoff_turn_id"),
	handoffRequestId: text("handoff_request_id"),
	handoffRequestedAt: text("handoff_requested_at"),
	settledAt: text("settled_at"),
});

export const sessionTurn = sqliteTable("session_turn", {
	id: text("id").primaryKey(),
	sessionId: text("session_id").notNull(),
	status: text("status").notNull(),
	modelRef: text("model_ref").notNull(),
	thinkingLevel: text("thinking_level").notNull(),
	providerCalls: integer("provider_calls").notNull(),
	errorReason: text("error_reason"),
	executorGeneration: text("executor_generation"),
	executorRef: text("executor_ref"),
	usageJson: text("usage_json"),
	rev: integer("rev").notNull(),
	createdAt: text("created_at").notNull(),
	startedAt: text("started_at"),
	finishedAt: text("finished_at"),
});

export const sessionEntry = sqliteTable("session_entry", {
	sessionId: text("session_id").notNull(),
	seq: integer("seq").notNull(),
	turnId: text("turn_id"),
	role: text("role").notNull(),
	kind: text("kind").notNull(),
	partial: integer("partial").notNull(),
	payloadJson: text("payload_json").notNull(),
	rev: integer("rev").notNull(),
	execKey: text("exec_key"),
	requestId: text("request_id"),
	executorRef: text("executor_ref"),
	createdAt: text("created_at").notNull(),
});

export type SessionRow = typeof session.$inferSelect;
export type SessionTurnRow = typeof sessionTurn.$inferSelect;
export type SessionEntryRow = typeof sessionEntry.$inferSelect;
