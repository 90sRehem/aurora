import type { Migration } from "../../shared/store";

export const sessionMigrations: readonly Migration[] = [
	{
		version: 5,
		name: "session",
		statements: [
			`CREATE TABLE session (
				id TEXT PRIMARY KEY,
				project_id TEXT NULL REFERENCES project(id),
				cwd TEXT NOT NULL,
				title TEXT NOT NULL DEFAULT '',
				model_ref TEXT NOT NULL,
				thinking_level TEXT NOT NULL CHECK (thinking_level IN ('off','low','medium','high')),
				permission_mode TEXT NOT NULL DEFAULT 'ask' CHECK (permission_mode IN ('ask','auto')),
				status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
				executor_ref TEXT NULL,
				executor_state TEXT NOT NULL DEFAULT 'ready' CHECK (executor_state IN ('ready','forking','diverged')),
				forked_from_session_id TEXT NULL REFERENCES session(id),
				forked_at_seq INTEGER NULL,
				rev INTEGER NOT NULL DEFAULT 0,
				last_active_at TEXT NOT NULL,
				created_at TEXT NOT NULL,
				closed_at TEXT NULL
			);`,
			`CREATE INDEX idx_session_last_active ON session (last_active_at DESC, id);`,
		],
	},
	{
		version: 6,
		name: "session_turn_and_entry",
		statements: [
			`CREATE TABLE session_turn (
				id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL REFERENCES session(id),
				status TEXT NOT NULL CHECK (status IN ('queued','running','recovering','confirmed','interrupted','refused')),
				model_ref TEXT NOT NULL,
				thinking_level TEXT NOT NULL CHECK (thinking_level IN ('off','low','medium','high')),
				provider_calls INTEGER NOT NULL DEFAULT 0 CHECK (provider_calls IN (0,1)),
				error_reason TEXT NULL CHECK (error_reason IN ('executor_lost','provider_failed','provider_not_configured','provider_auth_expired','aborted','daemon_restart','session_closed','approval_delivery_failed')),
				executor_generation TEXT NULL,
				executor_ref TEXT NULL,
				usage_json TEXT NULL,
				rev INTEGER NOT NULL DEFAULT 0,
				created_at TEXT NOT NULL,
				started_at TEXT NULL,
				finished_at TEXT NULL
			);`,
			`CREATE INDEX idx_session_turn_session_created ON session_turn (session_id, created_at);`,
			`CREATE UNIQUE INDEX idx_session_turn_one_active ON session_turn (session_id) WHERE status IN ('running','recovering');`,
			`CREATE TABLE session_entry (
				session_id TEXT NOT NULL REFERENCES session(id),
				seq INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 999999999999999),
				turn_id TEXT NULL REFERENCES session_turn(id),
				role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
				kind TEXT NOT NULL CHECK (kind IN ('message','tool_call','tool_result','diff_card','run_yourself','follow_up','interrupt','notice')),
				partial INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0,1)),
				payload_json TEXT NOT NULL CHECK (length(payload_json) <= 262144),
				rev INTEGER NOT NULL,
				exec_key TEXT NULL,
				request_id TEXT NULL,
				executor_ref TEXT NULL,
				created_at TEXT NOT NULL,
				PRIMARY KEY (session_id, seq)
			);`,
			`CREATE UNIQUE INDEX idx_session_entry_executor_ref ON session_entry (session_id, executor_ref) WHERE executor_ref IS NOT NULL;`,
			`CREATE UNIQUE INDEX idx_session_entry_request ON session_entry (session_id, request_id) WHERE request_id IS NOT NULL;`,
			`CREATE UNIQUE INDEX idx_session_entry_exec_key ON session_entry (exec_key) WHERE exec_key IS NOT NULL;`,
		],
	},
];
