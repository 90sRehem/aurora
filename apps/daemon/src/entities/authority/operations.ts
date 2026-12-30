import type { EffectCapability, EffectOrigin, OperationCapability } from "../../shared/effect-context";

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
	readonly [key: string]: unknown;
};

export type OperationDefinition = {
	readonly action: string;
	readonly capability: OperationCapability;
	readonly allowedOrigins: readonly EffectOrigin[];
	readonly mode: "db" | "external";
	readonly deriveTarget: (input: EffectInput) => string;
};

export const operationCatalog: Readonly<Record<string, OperationDefinition>> = {
	"project.register": {
		action: "project.register",
		capability: "none",
		allowedOrigins: ["operator"],
		mode: "db",
		deriveTarget: (input) => `project:${input.projectId ?? "unknown"}`,
	},
};

export function lookupOperation(name: string): OperationDefinition | null {
	if (!Object.hasOwn(operationCatalog, name)) {
		return null;
	}
	return operationCatalog[name] ?? null;
}
