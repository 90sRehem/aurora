import {
	shellTarget,
	workspaceTarget,
	type EffectCapability,
	type EffectOrigin,
	type OperationCapability,
} from "../../shared/effect-context";

export type EffectInput = {
	readonly origin: EffectOrigin;
	readonly projectId?: string | null;
	readonly sessionId?: string | null;
	readonly target?: string;
	readonly capability?: EffectCapability;
	readonly scope?: "once" | "session" | "always";
	readonly requestId?: string;
	readonly grantId?: string;
	readonly headSha?: string;
	readonly path?: string;
	readonly content?: string;
	readonly argv?: readonly string[];
	readonly approvalId?: string;
	readonly turnId?: string;
	readonly generation?: string;
	readonly [key: string]: unknown;
};

export type OperationDefinition = {
	readonly action: string;
	readonly capability: OperationCapability;
	readonly allowedOrigins: readonly EffectOrigin[];
	readonly mode: "db" | "external";
	readonly deriveTarget: (input: EffectInput) => string;
};

function repoTarget(input: EffectInput): string {
	const relPath = input.path ?? input.target ?? "";
	return workspaceTarget(input.projectId ?? null, relPath);
}

function sessionTargetOf(input: EffectInput): string {
	return `session:${typeof input.sessionId === "string" && input.sessionId !== "" ? input.sessionId : "unknown"}`;
}

function approvalTargetOf(input: EffectInput): string {
	const approvalId = typeof input.approvalId === "string" && input.approvalId !== "" ? input.approvalId : "unknown";
	return `approval:${approvalId}`;
}

function grantTargetOf(input: EffectInput): string {
	return `grant:${typeof input.grantId === "string" && input.grantId !== "" ? input.grantId : "unknown"}`;
}

function shellArgv(input: EffectInput): readonly string[] {
	if (!Array.isArray(input.argv)) {
		return [];
	}
	return input.argv.filter((item): item is string => typeof item === "string");
}

export const operationCatalog: Readonly<Record<string, OperationDefinition>> = {
	"project.register": {
		action: "project.register",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: (input) => `project:${input.projectId ?? "unknown"}`,
	},
	"grant.create": {
		action: "grant.create",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: (input) => `project:${input.projectId ?? "unknown"}`,
	},
	"grant.revoke": {
		action: "grant.revoke",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: (input) => `grant:${input.grantId ?? "unknown"}`,
	},
	"config.override.write": {
		action: "config.override.write",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: () => "config:theme",
	},
	"config.override.clear": {
		action: "config.override.clear",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: () => "config:theme",
	},
	"effect.recover": {
		action: "effect.recover",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: () => "effect_audit:reserved",
	},
	"session.create": {
		action: "session.create",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.update": {
		action: "session.update",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.message": {
		action: "session.message",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.fork": {
		action: "session.fork",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.abort": {
		action: "session.abort",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.close": {
		action: "session.close",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.record": {
		action: "session.record",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"session.recover": {
		action: "session.recover",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: sessionTargetOf,
	},
	"grant.mint": {
		action: "grant.mint",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: grantTargetOf,
	},
	"grant.revoke.system": {
		action: "grant.revoke.system",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: grantTargetOf,
	},
	"approval.create": {
		action: "approval.create",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: approvalTargetOf,
	},
	"approval.expire": {
		action: "approval.expire",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: approvalTargetOf,
	},
	"approval.deliver": {
		action: "approval.deliver",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "db",
		deriveTarget: approvalTargetOf,
	},
	"approval.resolve": {
		action: "approval.resolve",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: approvalTargetOf,
	},
	"repo.read": {
		action: "repo.read",
		capability: "read",
		allowedOrigins: ["session", "factory_run"],
		mode: "external",
		deriveTarget: repoTarget,
	},
	"repo.write": {
		action: "repo.write",
		capability: "edit",
		allowedOrigins: ["session", "factory_run"],
		mode: "external",
		deriveTarget: repoTarget,
	},
	"shell.exec": {
		action: "shell.exec",
		capability: "shell",
		allowedOrigins: ["session", "factory_run"],
		mode: "external",
		deriveTarget: (input) => shellTarget(input.projectId ?? null, shellArgv(input)),
	},
	"worktree.acquire": {
		action: "worktree.acquire",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "external",
		deriveTarget: (input) =>
			`worktree:${input.projectId ?? "unknown"}:${typeof input.sessionId === "string" && input.sessionId !== "" ? input.sessionId : "unknown"}`,
	},
	"worktree.release": {
		action: "worktree.release",
		capability: "none",
		allowedOrigins: ["operator", "system"],
		mode: "external",
		deriveTarget: (input) =>
			`worktree:${input.projectId ?? "unknown"}:${typeof input.sessionId === "string" && input.sessionId !== "" ? input.sessionId : "unknown"}`,
	},
	"worktree.discard": {
		action: "worktree.discard",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "external",
		deriveTarget: (input) =>
			`worktree:${input.projectId ?? "unknown"}:${typeof input.sessionId === "string" && input.sessionId !== "" ? input.sessionId : "unknown"}`,
	},
	"worktree.reconcile": {
		action: "worktree.reconcile",
		capability: "none",
		allowedOrigins: ["system"],
		mode: "external",
		deriveTarget: (input) =>
			`worktree:${input.projectId ?? "unknown"}:${typeof input.sessionId === "string" && input.sessionId !== "" ? input.sessionId : "system"}`,
	},
	"owner.run_yourself": {
		action: "owner.run_yourself",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "external",
		deriveTarget: (input) =>
			typeof input.target === "string" && input.target !== ""
				? input.target
				: `run_yourself:${input.sessionId ?? "unknown"}:${typeof input.seq === "number" ? input.seq : "unknown"}:${typeof input.commandSha256 === "string" ? input.commandSha256 : "unknown"}`,
	},
	"pr.merge": {
		action: "pr.merge",
		capability: "merge",
		allowedOrigins: ["session", "factory_run"],
		mode: "external",
		deriveTarget: (input) => (typeof input.target === "string" ? input.target : "unknown"),
	},
};

export function lookupOperation(name: string): OperationDefinition | null {
	if (!Object.hasOwn(operationCatalog, name)) {
		return null;
	}
	return operationCatalog[name] ?? null;
}
