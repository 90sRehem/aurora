import type { Migration } from "../../shared/store";

export const approvalMigrations: readonly Migration[] = [
	{
		version: 8,
		name: "approval_request",
		statements: [
			`CREATE TABLE approval_request (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK (kind IN ('tool_permission','factory_gate','merge_authorization')),
				source_type TEXT NOT NULL CHECK (source_type IN ('session','factory_run')),
				source_id TEXT NOT NULL,
				source_turn_id TEXT NULL REFERENCES session_turn(id),
				title TEXT NOT NULL,
				prompt TEXT NOT NULL,
				options_json TEXT NULL,
				context_json TEXT NOT NULL,
				action_digest TEXT NULL,
				inspectable INTEGER NOT NULL DEFAULT 1 CHECK (inspectable IN (0,1)),
				executor_generation TEXT NULL,
				executor_conversation_ref TEXT NULL,
				executor_task_ref TEXT NULL,
				gate_key TEXT NULL,
				status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','replied','expired')),
				resolution_action TEXT NULL,
				resolution_note TEXT NULL,
				resolution_grant_id TEXT NULL REFERENCES auth_grant(id),
				delivery_state TEXT NOT NULL DEFAULT 'none' CHECK (delivery_state IN ('none','pending','delivered','failed')),
				delivery_attempts INTEGER NOT NULL DEFAULT 0,
				rev INTEGER NOT NULL,
				resolved_at TEXT NULL,
				created_at TEXT NOT NULL,
				CHECK ((status = 'pending') = (resolved_at IS NULL))
			);`,
			`CREATE INDEX idx_approval_status_created ON approval_request (status, created_at);`,
			`CREATE INDEX idx_approval_source_status ON approval_request (source_type, source_id, status);`,
			`CREATE UNIQUE INDEX idx_approval_rev ON approval_request (rev);`,
		],
	},
];
