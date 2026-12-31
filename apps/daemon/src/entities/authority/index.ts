import {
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
	findEffectiveGrant,
	findGrantById,
	findLiveSessionAutoGrant,
	findLiveSessionDefaultReadGrant,
	hasAnySessionDefaultReadGrant,
	findGrantRequest,
	findLiveAlwaysGrant,
	insertGrant,
	insertGrantRequest,
	listLiveSessionAutoGrants,
	listLiveSessionGrants,
	revokeGrantLive,
	type AuthGrant,
	type GrantCapability,
	type GrantMatchQuery,
	type GrantProvenance,
	type GrantRequestRecord,
	type GrantScope,
	type LiveAlwaysQuery,
} from "./grants";
import { authorityMigrations, authoritySessionMigrations } from "./migrations";
import type { EffectInput } from "./operations";

export { authorityMigrations, authoritySessionMigrations };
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
	findEffectiveGrant,
	findGrantById,
	findLiveSessionAutoGrant,
	findLiveSessionDefaultReadGrant,
	hasAnySessionDefaultReadGrant,
	findGrantRequest,
	findLiveAlwaysGrant,
	insertGrant,
	insertGrantRequest,
	listGrantsForApproval,
	listLiveSessionAutoGrants,
	listLiveSessionGrants,
	revokeGrantLive,
	type AuthGrant,
	type GrantCapability,
	type GrantMatchQuery,
	type GrantProvenance,
	type GrantRequestRecord,
	type GrantScope,
	type LiveAlwaysQuery,
} from "./grants";
export {
	findAuditRow,
	insertAuditRow,
	listAuditRows,
	listAuditRowsByOutcome,
	markReservedUnknown,
	settleReservedAuditRow,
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
	readonly sessionId: string | null;
	readonly capability: GrantCapability;
	readonly scope?: GrantScope;
	readonly provenance?: GrantProvenance;
	readonly boundApprovalId?: string | null;
	readonly boundTarget?: string | null;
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
	reserveExternal(
		operationName: string,
		input: EffectInput,
		reservedReason?: string | null,
	): { readonly operationId: string };
	settleReserved(
		operationId: string,
		outcome: "completed" | "failed" | "unknown" | "refused",
		reason: string | null,
		settledAt?: string,
	): number;
	ageReserved(maxAgeMs: number): number;
	findEffect(operationId: string): EffectAuditRecord | null;
	listEffects(): readonly EffectAuditRecord[];
	listUncertain(): readonly EffectAuditRecord[];
	recoverReserved(): number;
	endSession(sessionId: string): number;
	endSessionIn(tx: TxScope, sessionId: string): number;
	revokeSessionAutoGrants(tx: TxScope, sessionId: string): number;
	findEffectiveGrant(tx: TxScope, query: GrantMatchQuery): AuthGrant | null;
	findSessionDefaultReadGrant(tx: TxScope, sessionId: string, projectId: string): AuthGrant | null;
	hasSessionDefaultReadGrant(tx: TxScope, sessionId: string, projectId: string): boolean;
	findSessionAutoGrant(tx: TxScope, sessionId: string, capability: GrantCapability): AuthGrant | null;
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
	readonly isSessionOpen?: (tx: TxScope, sessionId: string) => boolean;
	readonly isStopping?: () => boolean;
	readonly logger?: (line: string) => void;
};

export function createAuthority(options: AuthorityOptions): Authority {
	const now = options.now ?? (() => new Date());
	const newOperationId = options.newOperationId ?? defaultNewOperationId;
	const isSessionOpen = options.isSessionOpen;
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

	function endSessionIn(tx: TxScope, sessionId: string): number {
		let revoked = 0;
		const at = now().toISOString();
		for (const grant of listLiveSessionGrants(tx, sessionId)) {
			boundary.run(
				"grant.revoke.system",
				{ origin: "system", grantId: grant.id, projectId: grant.projectId, sessionId },
				(ctx, ctxTx) => {
					if (revokeGrantLive(ctx, ctxTx, grant.id, at)) {
						revoked += 1;
					}
				},
				tx,
			);
		}
		return revoked;
	}

	function endSession(sessionId: string): number {
		return unitOfWork(options.store, (tx) => endSessionIn(tx, sessionId));
	}

	function revokeSessionAutoGrants(tx: TxScope, sessionId: string): number {
		let revoked = 0;
		const at = now().toISOString();
		for (const grant of listLiveSessionAutoGrants(tx, sessionId)) {
			boundary.run(
				"grant.revoke.system",
				{ origin: "system", grantId: grant.id, projectId: grant.projectId, sessionId },
				(ctx, ctxTx) => {
					if (revokeGrantLive(ctx, ctxTx, grant.id, at)) {
						revoked += 1;
					}
				},
				tx,
			);
		}
		return revoked;
	}

	function mintSessionGrant(tx: TxScope, input: MintSessionGrantInput): AuthGrant {
		const scope = input.scope ?? "session";
		const projectId = input.projectId ?? null;
		if (projectId === null && (input.sessionId === null || input.sessionId === "")) {
			throw new AppError(
				"invalid_request",
				"A grant requires a project id or a session id.",
				400,
			);
		}
		if (
			input.sessionId !== null &&
			isSessionOpen !== undefined &&
			!isSessionOpen(tx, input.sessionId)
		) {
			throw new AppError("session_not_open", "The session is not open.", 409);
		}
		const provenance = input.provenance ?? "session_default";
		const boundApprovalId = input.boundApprovalId ?? null;
		const boundTarget = input.boundTarget ?? null;
		const grant: AuthGrant = {
			id: newPrefixedId("grt"),
			scope,
			capability: input.capability,
			projectId,
			sessionId: input.sessionId,
			spentAt: null,
			revokedAt: null,
			createdAt: now().toISOString(),
			provenance,
			orphanSessionRef: null,
			boundTarget,
			boundApprovalId,
		};
		return boundary.run(
			"grant.mint",
			{ origin: "system", grantId: grant.id, projectId, sessionId: input.sessionId ?? null },
			(ctx, ctxTx) => {
				insertGrant(ctx, ctxTx, grant);
				return grant;
			},
			tx,
		);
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
		reserveExternal: boundary.reserveExternal,
		settleReserved: boundary.settleReserved,
		ageReserved: boundary.ageReserved,
		findEffect: boundary.findEffect,
		listEffects: boundary.listEffects,
		listUncertain: boundary.listUncertain,
		recoverReserved: boundary.recoverReserved,
		endSession,
		endSessionIn,
		revokeSessionAutoGrants,
		findEffectiveGrant: (tx, query) => findEffectiveGrant(tx, query),
		findSessionDefaultReadGrant: (tx, sessionId, projectId) =>
			findLiveSessionDefaultReadGrant(tx, sessionId, projectId),
		hasSessionDefaultReadGrant: (tx, sessionId, projectId) =>
			hasAnySessionDefaultReadGrant(tx, sessionId, projectId),
		findSessionAutoGrant: (tx, sessionId, capability) =>
			findLiveSessionAutoGrant(tx, sessionId, capability),
		mintSessionGrant,
		grants,
	};
}
