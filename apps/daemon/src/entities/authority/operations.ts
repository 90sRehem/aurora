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
