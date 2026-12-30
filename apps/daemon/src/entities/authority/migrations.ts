import type { Migration } from "../../shared/store";

export const authorityMigrations: readonly Migration[] = [
	{
		version: 2,
		name: "auth_grant_and_request",
		statements: [
			`CREATE TABLE auth_grant (
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL CHECK (scope IN ('once','session','always')),
				capability TEXT NOT NULL CHECK (capability IN ('read','edit','shell','delivery','merge')),
				project_id TEXT NULL REFERENCES project(id),
				session_id TEXT NULL,
				spent_at TEXT NULL,
				revoked_at TEXT NULL,
				created_at TEXT NOT NULL,
				CHECK (project_id IS NOT NULL OR session_id IS NOT NULL),
				CHECK (scope <> 'session' OR session_id IS NOT NULL),
				CHECK (scope <> 'always' OR project_id IS NOT NULL)
			);`,
			`CREATE INDEX idx_auth_grant_project_capability_scope ON auth_grant (project_id, capability, scope);`,
			`CREATE TABLE grant_request (
				request_id TEXT PRIMARY KEY,
				request_hash TEXT NOT NULL,
				grant_id TEXT NOT NULL REFERENCES auth_grant(id),
				created_at TEXT NOT NULL
			);`,
		],
	},
	{
		version: 3,
		name: "effect_audit",
		statements: [
			`CREATE TABLE effect_audit (
				operation_id TEXT PRIMARY KEY,
				origin TEXT NOT NULL CHECK (origin IN ('session','factory_run','operator','system')),
				action TEXT NOT NULL,
				target TEXT NOT NULL,
				grant_id TEXT NULL REFERENCES auth_grant(id),
				outcome TEXT NOT NULL CHECK (outcome IN ('refused','reserved','completed','failed','unknown')),
				reason TEXT NULL,
				created_at TEXT NOT NULL,
				settled_at TEXT NULL
			);`,
			`CREATE INDEX idx_effect_audit_target_created ON effect_audit (target, created_at);`,
			`CREATE INDEX idx_effect_audit_outcome ON effect_audit (outcome);`,
		],
	},
];
