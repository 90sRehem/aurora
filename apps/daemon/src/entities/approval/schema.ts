import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const approvalRequest = sqliteTable("approval_request", {
	id: text("id").primaryKey(),
	kind: text("kind").notNull(),
	sourceType: text("source_type").notNull(),
	sourceId: text("source_id").notNull(),
	sourceTurnId: text("source_turn_id"),
	title: text("title").notNull(),
	prompt: text("prompt").notNull(),
	optionsJson: text("options_json"),
	contextJson: text("context_json").notNull(),
	actionDigest: text("action_digest"),
	inspectable: integer("inspectable").notNull(),
	executorGeneration: text("executor_generation"),
	executorConversationRef: text("executor_conversation_ref"),
	executorTaskRef: text("executor_task_ref"),
	gateKey: text("gate_key"),
	status: text("status").notNull(),
	resolutionAction: text("resolution_action"),
	resolutionNote: text("resolution_note"),
	resolutionGrantId: text("resolution_grant_id"),
	deliveryState: text("delivery_state").notNull(),
	deliveryAttempts: integer("delivery_attempts").notNull(),
	rev: integer("rev").notNull(),
	resolvedAt: text("resolved_at"),
	createdAt: text("created_at").notNull(),
});

export type ApprovalRequestRow = typeof approvalRequest.$inferSelect;
