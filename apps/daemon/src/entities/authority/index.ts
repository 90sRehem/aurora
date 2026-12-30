import {
	createEffectContext,
	type EffectContext,
	type EffectEligibility,
	type EffectPermit,
	type ExecutorIsolation,
} from "../../shared/effect-context";
import { AppError } from "../../shared/errors";
import { newPrefixedId } from "../../shared/ids";
import { unitOfWork, type Store, type TxScope } from "../../shared/store";
import type { EffectAuditRecord } from "./audit";
import {
	createEffectBoundary,
	defaultNewOperationId,
	type ChecksProbe,
	type MergeAuthority,
} from "./effect-boundary";
import {
	findGrantById,
	findGrantRequest,
	findLiveAlwaysGrant,
	insertGrant,
	insertGrantRequest,
	revokeGrantLive,
	revokeSessionGrants,
	type AuthGrant,
	type GrantCapability,
	type GrantRequestRecord,
	type GrantScope,
	type LiveAlwaysQuery,
} from "./grants";
import { authorityMigrations } from "./migrations";
import type { EffectInput } from "./operations";

export { authorityMigrations };
export {
	createEffectBoundary,
	defaultNewOperationId,
	type ChecksProbe,
	type ChecksProbeStatus,
	type EffectBoundary,
	type EffectBoundaryOptions,
	type MergeApproval,
	type MergeAuthority,
} from "./effect-boundary";
export {
	findGrantById,
	findGrantRequest,
	findLiveAlwaysGrant,
	insertGrant,
	insertGrantRequest,
	revokeGrantLive,
	revokeSessionGrants,
	type AuthGrant,
	type GrantCapability,
	type GrantMatchQuery,
	type GrantRequestRecord,
	type GrantScope,
	type LiveAlwaysQuery,
} from "./grants";
export {
	insertAuditRow,
	listAuditRows,
	listAuditRowsByOutcome,
	markReservedUnknown,
	updateAuditRow,
	type AuditInsert,
	type AuditOutcome,
	type EffectAuditRecord,
} from "./audit";
export {
	lookupOperation,
	operationCatalog,
	type EffectInput,
	type OperationDefinition,
} from "./operations";
export type { AuthGrantRow, EffectAuditRow, GrantRequestRow } from "./schema";
export { EffectIndeterminate } from "../../shared/effect-context";
export type { ExecutorIsolation } from "../../shared/effect-context";

export type MintSessionGrantInput = {
	readonly projectId?: string | null;
	readonly sessionId: string;
	readonly capability: GrantCapability;
	readonly scope?: GrantScope;
};

export type AuthorityGrantsFacade = {
	findRequest(tx: TxScope, requestId: string): GrantRequestRecord | null;
	findById(tx: TxScope, id: string): AuthGrant | null;
	findLiveAlways(tx: TxScope, query: LiveAlwaysQuery): AuthGrant | null;
	insert(context: EffectContext, tx: TxScope, grant: AuthGrant): void;
	insertRequest(context: EffectContext, tx: TxScope, request: GrantRequestRecord): void;
	revokeLive(context: EffectContext, tx: TxScope, id: string, revokedAt: string): boolean;
};

export type Authority = {
	run<T>(
		operationName: string,
		input: EffectInput,
		apply: (context: EffectContext, tx: TxScope) => T,
		tx?: TxScope,
	): T;
	runExternal<T>(
		operationName: string,
		input: EffectInput,
		call: (permit: EffectPermit) => Promise<T>,
	): Promise<T>;
	listEffects(): readonly EffectAuditRecord[];
	listUncertain(): readonly EffectAuditRecord[];
	recoverReserved(): number;
	endSession(sessionId: string): number;
	mintSessionGrant(tx: TxScope, input: MintSessionGrantInput): AuthGrant;
	grants: AuthorityGrantsFacade;
};

export type AuthorityOptions = {
	readonly store: Store;
	readonly now?: () => Date;
	readonly newOperationId?: () => string;
	readonly checksProbe?: ChecksProbe;
	readonly mergeAuthority?: MergeAuthority;
	readonly executorIsolation?: ExecutorIsolation;
	readonly effectEligibility?: EffectEligibility;
	readonly isStopping?: () => boolean;
	readonly logger?: (line: string) => void;
};

export function createAuthority(options: AuthorityOptions): Authority {
	const now = options.now ?? (() => new Date());
	const newOperationId = options.newOperationId ?? defaultNewOperationId;
	const boundary = createEffectBoundary({
		store: options.store,
		now,
		newOperationId,
		checksProbe: options.checksProbe,
		mergeAuthority: options.mergeAuthority,
		executorIsolation: options.executorIsolation,
		effectEligibility: options.effectEligibility,
		isStopping: options.isStopping,
		logger: options.logger,
	});

	function endSession(sessionId: string): number {
		const state = createEffectContext({
			operationId: newOperationId(),
			action: "grant.revoke",
			capability: "none",
			origin: "system",
			canonicalTarget: `session:${sessionId}`,
			projectId: null,
			sessionId,
		});
		try {
			return unitOfWork(options.store, (tx) =>
				revokeSessionGrants(state.context, tx, sessionId, now().toISOString()),
			);
		} finally {
			state.close();
		}
	}

	function mintSessionGrant(tx: TxScope, input: MintSessionGrantInput): AuthGrant {
		const scope = input.scope ?? "session";
		const projectId = input.projectId ?? null;
		if (projectId === null && input.sessionId === "") {
			throw new AppError(
				"invalid_request",
				"A grant requires a project id or a session id.",
				400,
			);
		}
		const grant: AuthGrant = {
			id: newPrefixedId("grt"),
			scope,
			capability: input.capability,
			projectId,
			sessionId: input.sessionId,
			spentAt: null,
			revokedAt: null,
			createdAt: now().toISOString(),
		};
		const state = createEffectContext({
			operationId: newOperationId(),
			action: "grant.create",
			capability: "none",
			origin: "system",
			canonicalTarget: `project:${projectId ?? "unknown"}`,
			projectId,
			sessionId: input.sessionId,
		});
		try {
			insertGrant(state.context, tx, grant);
		} finally {
			state.close();
		}
		return grant;
	}

	const grants: AuthorityGrantsFacade = {
		findRequest: findGrantRequest,
		findById: findGrantById,
		findLiveAlways: findLiveAlwaysGrant,
		insert: insertGrant,
		insertRequest: insertGrantRequest,
		revokeLive: revokeGrantLive,
	};

	return {
		run: boundary.run,
		runExternal: boundary.runExternal,
		listEffects: boundary.listEffects,
		listUncertain: boundary.listUncertain,
		recoverReserved: boundary.recoverReserved,
		endSession,
		mintSessionGrant,
		grants,
	};
}
