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

export const authoritySessionMigrations: readonly Migration[] = [
	{
		version: 7,
		name: "auth_grant_session_fk_and_provenance",
		foreignKeys: "off",
		statements: [
			`CREATE TABLE auth_grant_v7 (
				id TEXT PRIMARY KEY,
				scope TEXT NOT NULL CHECK (scope IN ('once','session','always')),
				capability TEXT NOT NULL CHECK (capability IN ('read','edit','shell','delivery','merge')),
				project_id TEXT NULL REFERENCES project(id),
				session_id TEXT NULL REFERENCES session(id),
				spent_at TEXT NULL,
				revoked_at TEXT NULL,
				created_at TEXT NOT NULL,
				provenance TEXT NOT NULL DEFAULT 'manual' CHECK (provenance IN ('manual','session_default','approval','auto_mode')),
				orphan_session_ref TEXT NULL,
				bound_target TEXT NULL,
				bound_approval_id TEXT NULL,
				CHECK (project_id IS NOT NULL OR session_id IS NOT NULL OR orphan_session_ref IS NOT NULL),
				CHECK (scope <> 'session' OR session_id IS NOT NULL OR orphan_session_ref IS NOT NULL),
				CHECK (scope <> 'always' OR project_id IS NOT NULL),
				CHECK (orphan_session_ref IS NULL OR (session_id IS NULL AND (revoked_at IS NOT NULL OR spent_at IS NOT NULL))),
				CHECK ((bound_approval_id IS NULL) = (bound_target IS NULL)),
				CHECK (bound_approval_id IS NULL OR (scope = 'once' AND provenance = 'approval'))
			);`,
			`INSERT INTO effect_audit (operation_id, origin, action, target, grant_id, outcome, reason, created_at, settled_at)
			 SELECT 'op_' || lower(hex(randomblob(16))), 'system', 'grant.revoke.system', 'grant:' || id, id, 'completed', 'orphan_session',
			        strftime('%Y-%m-%dT%H:%M:%fZ','now'), strftime('%Y-%m-%dT%H:%M:%fZ','now')
			 FROM auth_grant
			 WHERE session_id IS NOT NULL
			   AND session_id NOT IN (SELECT id FROM session)
			   AND revoked_at IS NULL
			   AND spent_at IS NULL;`,
			`UPDATE auth_grant
			 SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
			 WHERE session_id IS NOT NULL
			   AND session_id NOT IN (SELECT id FROM session)
			   AND revoked_at IS NULL
			   AND spent_at IS NULL;`,
			`INSERT INTO auth_grant_v7 (id, scope, capability, project_id, session_id, spent_at, revoked_at, created_at, provenance, orphan_session_ref, bound_target, bound_approval_id)
			 SELECT id, scope, capability, project_id,
			        CASE WHEN session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM session) THEN NULL ELSE session_id END,
			        spent_at, revoked_at, created_at, 'manual',
			        CASE WHEN session_id IS NOT NULL AND session_id NOT IN (SELECT id FROM session) THEN session_id ELSE NULL END,
			        NULL, NULL
			 FROM auth_grant;`,
			`DROP TABLE auth_grant;`,
			`ALTER TABLE auth_grant_v7 RENAME TO auth_grant;`,
			`CREATE INDEX idx_auth_grant_project_capability_scope ON auth_grant (project_id, capability, scope);`,
			`CREATE INDEX idx_auth_grant_session ON auth_grant (session_id, provenance);`,
		],
	},
];
