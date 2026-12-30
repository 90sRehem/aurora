import { createHash } from "node:crypto";
import { AppError } from "./errors";

export type EffectOrigin = "session" | "factory_run" | "operator" | "system";

export class EffectIndeterminate extends Error {
	constructor(message = "The external effect outcome is indeterminate.") {
		super(message);
		this.name = "EffectIndeterminate";
	}
}

export function workspaceTarget(projectId: string | null, relPath: string): string {
	return `workspace:${projectId ?? "none"}:${relPath}`;
}

export function shellTarget(projectId: string | null, argv: readonly string[]): string {
	const hash = createHash("sha256").update(JSON.stringify(argv)).digest("hex");
	return `shell:${projectId ?? "unknown"}:${hash}`;
}

export type EffectCapability = "read" | "edit" | "shell" | "delivery" | "merge";

export type EffectEligibilityQuery = {
	readonly sessionId: string | null;
	readonly turnId: string | null;
	readonly generation: string | null;
};

export type EffectEligibility = {
	isEligible(query: EffectEligibilityQuery): boolean;
	ineligibilityReason?(query: EffectEligibilityQuery): string | null;
};

export type OperationCapability = EffectCapability | "none";

export type EffectContext = {
	readonly [contextBrand]: "effect-context";
	readonly operationId: string;
	readonly action: string;
	readonly capability: OperationCapability;
	readonly origin: EffectOrigin;
	readonly canonicalTarget: string;
	readonly projectId: string | null;
	readonly sessionId: string | null;
};

const contextBrand: unique symbol = Symbol("aurora.effect-context");

export type EffectContextInit = {
	readonly operationId: string;
	readonly action: string;
	readonly capability: OperationCapability;
	readonly origin: EffectOrigin;
	readonly canonicalTarget: string;
	readonly projectId: string | null;
	readonly sessionId: string | null;
};

export type EffectContextState = {
	readonly context: EffectContext;
	close(): void;
};

const closedContexts = new WeakSet<object>();

export function createEffectContext(init: EffectContextInit): EffectContextState {
	const context: EffectContext = {
		[contextBrand]: "effect-context",
		operationId: init.operationId,
		action: init.action,
		capability: init.capability,
		origin: init.origin,
		canonicalTarget: init.canonicalTarget,
		projectId: init.projectId,
		sessionId: init.sessionId,
	};
	return {
		context,
		close() {
			closedContexts.add(context);
		},
	};
}

export function assertEffectContextOpen(context: EffectContext): void {
	if (closedContexts.has(context)) {
		throw new AppError("effect_context_closed", "The effect context is closed.", 500);
	}
}

export type ExecutorIsolationKind = "none" | "landlock" | "bwrap";

export type ExecutorIsolation = {
	readonly kind: ExecutorIsolationKind;
	verify(): Promise<boolean>;
	wrap(argv: readonly string[]): readonly string[];
};

export function defaultExecutorIsolation(): ExecutorIsolation {
	return {
		kind: "none",
		async verify() {
			return false;
		},
		wrap(argv) {
			return argv;
		},
	};
}

export type EffectPermit = {
	readonly [permitBrand]: "effect-permit";
	readonly operationId: string;
	readonly action: string;
	readonly capability: OperationCapability;
	readonly canonicalTarget: string;
	readonly origin: EffectOrigin;
	readonly projectId: string | null;
	readonly sessionId: string | null;
	readonly expectedHeadSha: string | undefined;
	readonly isolation: ExecutorIsolation;
};

const permitBrand: unique symbol = Symbol("aurora.effect-permit");

export type EffectPermitInit = {
	readonly operationId: string;
	readonly action: string;
	readonly capability: OperationCapability;
	readonly canonicalTarget: string;
	readonly origin: EffectOrigin;
	readonly projectId: string | null;
	readonly sessionId: string | null;
	readonly expectedHeadSha?: string;
	readonly isolation?: ExecutorIsolation;
};

export type EffectPermitState = {
	readonly permit: EffectPermit;
	close(): void;
};

const closedPermits = new WeakSet<object>();
const issuedPermits = new WeakSet<object>();
const claimedPermits = new WeakSet<object>();

export function registerIssuedPermit(permit: EffectPermit): void {
	issuedPermits.add(permit);
}

export function createEffectPermit(init: EffectPermitInit): EffectPermitState {
	const permit: EffectPermit = {
		[permitBrand]: "effect-permit",
		operationId: init.operationId,
		action: init.action,
		capability: init.capability,
		canonicalTarget: init.canonicalTarget,
		origin: init.origin,
		projectId: init.projectId,
		sessionId: init.sessionId,
		expectedHeadSha: init.expectedHeadSha,
		isolation: init.isolation ?? defaultExecutorIsolation(),
	};
	return {
		permit,
		close() {
			closedPermits.add(permit);
		},
	};
}

export function assertEffectPermitOpen(permit: EffectPermit): void {
	if (!issuedPermits.has(permit)) {
		throw new AppError(
			"permit_invalid",
			"The effect permit was not issued by the effect boundary.",
			403,
		);
	}
	if (closedPermits.has(permit)) {
		throw new AppError("permit_closed", "The effect permit is closed.", 403);
	}
}

export function claimEffectPermit(permit: EffectPermit): void {
	assertEffectPermitOpen(permit);
	if (claimedPermits.has(permit)) {
		throw new AppError("permit_reused", "The effect permit was already claimed.", 409);
	}
	claimedPermits.add(permit);
}

export function isEffectPermitClosed(permit: EffectPermit): boolean {
	return closedPermits.has(permit);
}
