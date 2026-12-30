import {
	createEffectContext,
	createEffectPermit,
	defaultExecutorIsolation,
	EffectIndeterminate,
	registerIssuedPermit,
	type EffectContext,
	type EffectEligibility,
	type EffectPermit,
	type ExecutorIsolation,
} from "../../shared/effect-context";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { newPrefixedId } from "../../shared/ids";
import { runInSavepoint, unitOfWork, type Store, type TxScope } from "../../shared/store";
import {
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
import {
	listCandidateGrants,
	listGrantsForApproval,
	markGrantSpent,
	type AuthGrant,
} from "./grants";
import { lookupOperation, type EffectInput, type OperationDefinition } from "./operations";

export type MergeApproval = {
	readonly approvalId: string;
	readonly target: string;
	readonly approvedHeadSha: string;
	readonly expiresAt: string;
};

export type MergeAuthority = {
	resolve(target: string): MergeApproval | null;
};

export type ChecksProbeStatus = "green" | "pending" | "failing" | "missing";

export type ChecksProbe = {
	status(target: string, headSha: string): Promise<ChecksProbeStatus>;
};

export type EffectBoundaryOptions = {
	readonly store: Store;
	readonly now: () => Date;
	readonly newOperationId: () => string;
	readonly checksProbe?: ChecksProbe;
	readonly mergeAuthority?: MergeAuthority;
	readonly executorIsolation?: ExecutorIsolation;
	readonly effectEligibility?: EffectEligibility;
	readonly isStopping?: () => boolean;
	readonly logger?: (line: string) => void;
};

export type EffectBoundary = {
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
		outcome: AuditOutcome,
		reason: string | null,
		settledAt?: string,
	): number;
	ageReserved(maxAgeMs: number): number;
	findEffect(operationId: string): EffectAuditRecord | null;
	listEffects(): readonly EffectAuditRecord[];
	listUncertain(): readonly EffectAuditRecord[];
	recoverReserved(): number;
};

class BoundaryRefusal extends Error {
	readonly code: string;
	readonly status: number;
	readonly details: Record<string, unknown>;
	readonly grantId: string | null;

	constructor(
		code: string,
		message: string,
		status: number,
		details: Record<string, unknown> = {},
		grantId: string | null = null,
	) {
		super(message);
		this.name = code;
		this.code = code;
		this.status = status;
		this.details = details;
		this.grantId = grantId;
	}

	toAppError(): AppError {
		return new AppError(this.code, this.message, this.status, this.details);
	}
}

function isThenable(value: unknown): boolean {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function isTimeoutFailure(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name.toLowerCase().includes("timeout") ||
			error.message.toLowerCase().includes("timed out"))
	);
}

function failureReason(error: unknown): string {
	if (error instanceof AppError) {
		return error.code;
	}
	return "failed";
}

type InternalContextInit = {
	readonly operationId: string;
	readonly action: string;
	readonly origin: EffectInput["origin"];
	readonly target: string;
	readonly projectId: string | null;
	readonly sessionId: string | null;
};

function withInternalContext<T>(init: InternalContextInit, fn: (context: EffectContext) => T): T {
	const state = createEffectContext({
		operationId: init.operationId,
		action: init.action,
		capability: "none",
		origin: init.origin,
		canonicalTarget: init.target,
		projectId: init.projectId,
		sessionId: init.sessionId,
	});
	try {
		return fn(state.context);
	} finally {
		state.close();
	}
}

function safeTarget(
	op: OperationDefinition | null,
	operationName: string,
	input: EffectInput,
): string {
	if (op !== null) {
		try {
			const target = op.deriveTarget(input);
			if (target !== "") {
				return target;
			}
		} catch {
			// Fall through to the input target or operation name.
		}
	}
	if (typeof input.target === "string" && input.target !== "") {
		return input.target;
	}
	return operationName;
}

const SCOPE_RANK: Readonly<Record<"once" | "session" | "always", number>> = {
	once: 1,
	session: 2,
	always: 3,
};

function pickNarrowest(candidates: readonly AuthGrant[]): AuthGrant | null {
	const sorted = candidates.toSorted((left, right) => {
		const rankDiff = SCOPE_RANK[left.scope] - SCOPE_RANK[right.scope];
		if (rankDiff !== 0) {
			return rankDiff;
		}
		if (left.createdAt !== right.createdAt) {
			return left.createdAt < right.createdAt ? -1 : 1;
		}
		return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
	});
	return sorted[0] ?? null;
}

function matchAndSpendGrant(
	scope: TxScope,
	context: EffectContext,
	definition: OperationDefinition,
	input: EffectInput,
	target: string,
	at: string,
): AuthGrant | null {
	if (input.origin === "operator" || input.origin === "system") {
		return null;
	}
	const capability = definition.capability;
	if (capability === "none") {
		throw new BoundaryRefusal(
			"missing_grant",
			"No matching grant authorizes this effect.",
			403,
			{ requiredScope: capability, target },
		);
	}
	const projectId = input.projectId ?? null;
	const sessionId = input.sessionId ?? null;
	const approvalId =
		typeof input.approvalId === "string" && input.approvalId !== "" ? input.approvalId : null;
	if (capability === "shell" && approvalId === null) {
		throw new BoundaryRefusal(
			"bound_grant_missing",
			"Model shell requires an approval-bound once grant.",
			403,
			{ requiredScope: capability, target },
		);
	}
	const requiresBound = capability === "shell" || approvalId !== null;
	const candidates = listCandidateGrants(scope, {
		capability,
		projectId,
		sessionId,
		approvalId,
		target,
		requireApproval: requiresBound,
	});
	const scoped =
		capability === "merge"
			? candidates.filter((candidate) => candidate.scope === "once")
			: candidates;
	const live = scoped.filter(
		(candidate) => candidate.scope !== "once" || candidate.spentAt === null,
	);
	if (live.length === 0) {
		if (requiresBound) {
			const boundRows = approvalId === null
				? []
				: listGrantsForApproval(scope, approvalId, target).filter(
						(candidate) => candidate.capability === capability,
					);
			const revoked = boundRows.find((candidate) => candidate.revokedAt !== null);
			if (revoked !== undefined) {
				throw new BoundaryRefusal(
					"bound_grant_missing",
					"The approval-bound grant is no longer live.",
					403,
					{ requiredScope: capability, target },
					revoked.id,
				);
			}
			const spentBound = boundRows.find(
				(candidate) => candidate.scope === "once" && candidate.spentAt !== null,
			);
			if (spentBound !== undefined) {
				throw new BoundaryRefusal(
					"grant_spent",
					"The matching once grant has already been spent.",
					403,
					{ requiredScope: capability, target },
					spentBound.id,
				);
			}
			throw new BoundaryRefusal(
				"bound_grant_missing",
				"The approval-bound grant is missing.",
				403,
				{ requiredScope: capability, target },
			);
		}
		const spentOnce = scoped.find(
			(candidate) => candidate.scope === "once" && candidate.spentAt !== null,
		);
		if (spentOnce !== undefined) {
			throw new BoundaryRefusal(
				"grant_spent",
				"The matching once grant has already been spent.",
				403,
				{ requiredScope: capability, target },
				spentOnce.id,
			);
		}
		throw new BoundaryRefusal(
			"missing_grant",
			"No matching grant authorizes this effect.",
			403,
			{ requiredScope: capability, target },
		);
	}
	const chosen = pickNarrowest(live);
	if (chosen === null) {
		throw new BoundaryRefusal(
			"missing_grant",
			"No matching grant authorizes this effect.",
			403,
			{ requiredScope: capability, target },
		);
	}
	if (chosen.scope === "once") {
		const spent = markGrantSpent(context, scope, chosen.id, at);
		if (!spent) {
			throw new BoundaryRefusal(
				"grant_spent",
				"The matching once grant has already been spent.",
				403,
				{ requiredScope: capability, target },
				chosen.id,
			);
		}
	}
	return chosen;
}

export function createEffectBoundary(options: EffectBoundaryOptions): EffectBoundary {
	const { store, now, newOperationId } = options;
	const checksProbe: ChecksProbe = options.checksProbe ?? {
		async status() {
			return "missing";
		},
	};
	const mergeAuthority: MergeAuthority = options.mergeAuthority ?? {
		resolve() {
			return null;
		},
	};
	const executorIsolation: ExecutorIsolation =
		options.executorIsolation ?? defaultExecutorIsolation();
	const effectEligibility = options.effectEligibility;
	const isStopping = options.isStopping;
	const logger = options.logger;
	function reportHookError(error: unknown): void {
		if (logger === undefined) {
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		logger(`audit_hook_failed: ${sanitizeMessage(message)}`);
	}
	const hookOptions = { onHookError: reportHookError };

	function writeInOwnTransaction(row: AuditInsert): void {
		unitOfWork(
			store,
			(tx) => {
				withInternalContext(
					{
						operationId: row.operationId,
						action: row.action,
						origin: row.origin,
						target: row.target,
						projectId: null,
						sessionId: null,
					},
					(context) => {
						insertAuditRow(context, tx, row);
					},
				);
			},
			hookOptions,
		);
	}

	function buildRefusedRow(
		operationName: string,
		input: EffectInput,
		op: OperationDefinition | null,
		refusal: BoundaryRefusal,
	): AuditInsert {
		const at = now().toISOString();
		return {
			operationId: newOperationId(),
			origin: input.origin,
			action: op?.action ?? operationName,
			target: safeTarget(op, operationName, input),
			grantId: refusal.grantId,
			outcome: "refused",
			reason: refusal.code,
			createdAt: at,
			settledAt: at,
		};
	}

	function refuseImmediately(
		operationName: string,
		input: EffectInput,
		op: OperationDefinition | null,
		refusal: BoundaryRefusal,
		outerTx?: TxScope,
	): never {
		if (outerTx !== undefined) {
			refuseInScope(outerTx, operationName, input, op, refusal);
		}
		writeInOwnTransaction(buildRefusedRow(operationName, input, op, refusal));
		throw refusal.toAppError();
	}

	function refuseInScope(
		scope: TxScope,
		operationName: string,
		input: EffectInput,
		op: OperationDefinition | null,
		refusal: BoundaryRefusal,
	): never {
		const row = buildRefusedRow(operationName, input, op, refusal);
		let written = false;
		const write = (): void => {
			if (written) {
				return;
			}
			written = true;
			try {
				writeInOwnTransaction(row);
			} catch (error) {
				reportHookError(error);
			}
		};
		scope.afterRollback(write);
		scope.afterCommit(write);
		throw refusal.toAppError();
	}

	function run<T>(
		operationName: string,
		input: EffectInput,
		apply: (context: EffectContext, tx: TxScope) => T,
		outerTx?: TxScope,
	): T {
		const op = lookupOperation(operationName);
		if (op === null) {
			refuseImmediately(
				operationName,
				input,
				null,
				new BoundaryRefusal(
					"unknown_operation",
					"The operation is not in the operation catalog.",
					400,
				),
				outerTx,
			);
		}
		const definition: OperationDefinition = op;
		if (!definition.allowedOrigins.includes(input.origin)) {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"origin_not_allowed",
					"The effect origin is not allowed for this operation.",
					403,
				),
				outerTx,
			);
		}
		if (definition.mode !== "db") {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"operation_mode_mismatch",
					"The operation is not a database effect operation.",
					400,
				),
				outerTx,
			);
		}

		const operationId = newOperationId();
		const createdAt = now().toISOString();
		const target = definition.deriveTarget(input);
		const projectId = input.projectId ?? null;
		const sessionId = input.sessionId ?? null;
		const contextState = createEffectContext({
			operationId,
			action: definition.action,
			capability: definition.capability,
			origin: input.origin,
			canonicalTarget: target,
			projectId,
			sessionId,
		});

		const execute = (scope: TxScope): T => {
			let grant: AuthGrant | null = null;
			try {
				grant = matchAndSpendGrant(
					scope,
					contextState.context,
					definition,
					input,
					target,
					createdAt,
				);
			} catch (error) {
				if (error instanceof BoundaryRefusal) {
					refuseInScope(scope, operationName, input, definition, error);
				}
				throw error;
			}

			let failure: unknown = null;
			const writeFailedRow = (): void => {
				writeInOwnTransaction({
					operationId,
					origin: input.origin,
					action: definition.action,
					target,
					grantId: grant?.id ?? null,
					outcome: "failed",
					reason: failureReason(failure),
					createdAt,
					settledAt: now().toISOString(),
				});
			};
			scope.afterRollback(() => {
				try {
					writeFailedRow();
				} catch (error) {
					reportHookError(error);
				}
			});
			void failure;

			try {
				insertAuditRow(contextState.context, scope, {
					operationId,
					origin: input.origin,
					action: definition.action,
					target,
					grantId: grant?.id ?? null,
					outcome: "completed",
					reason: null,
					createdAt,
					settledAt: createdAt,
				});
				const value = apply(contextState.context, scope);
				if (isThenable(value)) {
					contextState.close();
					throw new AppError(
						"effect_async_in_run",
						"EffectBoundary.run callback must be synchronous.",
						500,
					);
				}
				return value;
			} catch (error) {
				failure = error;
				throw error;
			}
		};

		try {
			if (outerTx !== undefined) {
				return runInSavepoint(store, (scope) => execute(scope), outerTx);
			}
			return unitOfWork(store, execute, hookOptions);
		} finally {
			contextState.close();
		}
	}

	async function runExternal<T>(
		operationName: string,
		input: EffectInput,
		call: (permit: EffectPermit) => Promise<T>,
	): Promise<T> {
		const op = lookupOperation(operationName);
		if (op === null) {
			refuseImmediately(
				operationName,
				input,
				null,
				new BoundaryRefusal(
					"unknown_operation",
					"The operation is not in the operation catalog.",
					400,
				),
			);
		}
		const definition: OperationDefinition = op;
		if (!definition.allowedOrigins.includes(input.origin)) {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"origin_not_allowed",
					"The effect origin is not allowed for this operation.",
					403,
				),
			);
		}
		if (definition.mode !== "external") {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"operation_mode_mismatch",
					"The operation is not an external effect operation.",
					400,
				),
			);
		}
		if (isStopping?.() === true) {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"daemon_stopping",
					"The daemon is stopping and no new effects may start.",
					503,
				),
			);
		}
		if (input.origin === "session" && effectEligibility !== undefined) {
			const query = {
				sessionId: typeof input.sessionId === "string" ? input.sessionId : null,
				turnId: typeof input.turnId === "string" ? input.turnId : null,
				generation: typeof input.generation === "string" ? input.generation : null,
			};
			const eligible =
				query.sessionId !== null &&
				query.turnId !== null &&
				query.generation !== null &&
				effectEligibility.isEligible(query);
			if (!eligible) {
				const reason = effectEligibility.ineligibilityReason?.(query) ?? "session_not_eligible";
				refuseImmediately(
					operationName,
					input,
					definition,
					new BoundaryRefusal(
						reason,
						"The session turn is no longer eligible for effects.",
						409,
					),
				);
			}
		}

		const target = definition.deriveTarget(input);
		const operationId = newOperationId();
		const createdAt = now().toISOString();
		const projectId = input.projectId ?? null;
		const sessionId = input.sessionId ?? null;
		const headSha = typeof input.headSha === "string" ? input.headSha : "";

		if (definition.action === "pr.merge") {
			const status = await checksProbe.status(target, headSha);
			if (status !== "green") {
				refuseImmediately(
					operationName,
					input,
					definition,
					new BoundaryRefusal(
						"checks_not_green",
						"Required checks are not green for the expected head.",
						409,
						{ status },
					),
				);
			}
		}

		const contextState = createEffectContext({
			operationId,
			action: definition.action,
			capability: definition.capability,
			origin: input.origin,
			canonicalTarget: target,
			projectId,
			sessionId,
		});

		try {
			unitOfWork(
				store,
				(scope) => {
					try {
						if (definition.action === "pr.merge") {
							const approval = mergeAuthority.resolve(target);
							if (approval === null) {
								throw new BoundaryRefusal(
									"merge_unauthorized",
									"No live operator approval authorizes this merge.",
									403,
								);
							}
							if (approval.target !== target) {
								throw new BoundaryRefusal(
									"merge_target_mismatch",
									"The merge approval belongs to another pull request.",
									403,
								);
							}
							const expiry = Date.parse(approval.expiresAt);
							if (!Number.isFinite(expiry) || expiry <= now().getTime()) {
								throw new BoundaryRefusal(
									"merge_authorization_expired",
									"The merge approval has expired.",
									403,
								);
							}
							if (headSha !== approval.approvedHeadSha) {
								throw new BoundaryRefusal(
									"head_mismatch",
									"The pull request head does not match the approved head.",
									409,
								);
							}
						}
						const grant = matchAndSpendGrant(
							scope,
							contextState.context,
							definition,
							input,
							target,
							createdAt,
						);
						insertAuditRow(contextState.context, scope, {
							operationId,
							origin: input.origin,
							action: definition.action,
							target,
							grantId: grant?.id ?? null,
							outcome: "reserved",
							reason: null,
							createdAt,
							settledAt: null,
						});
					} catch (error) {
						if (error instanceof BoundaryRefusal) {
							refuseInScope(scope, operationName, input, definition, error);
						}
						throw error;
					}
				},
				hookOptions,
			);
		} finally {
			contextState.close();
		}

		const permitState = createEffectPermit({
			operationId,
			action: definition.action,
			capability: definition.capability,
			canonicalTarget: target,
			origin: input.origin,
			projectId,
			sessionId,
			expectedHeadSha:
				definition.action === "pr.merge" && headSha !== "" ? headSha : undefined,
			isolation: definition.capability === "shell" ? executorIsolation : undefined,
		});
		registerIssuedPermit(permitState.permit);

		let result!: T;
		let failure: unknown = null;
		let outcome: "completed" | "failed" | "unknown" = "completed";
		let reason: string | null = null;
		try {
			result = await call(permitState.permit);
		} catch (error) {
			failure = error;
			if (error instanceof EffectIndeterminate) {
				outcome = "unknown";
				reason = "indeterminate";
			} else if (isTimeoutFailure(error)) {
				outcome = "unknown";
				reason = "timeout";
			} else {
				outcome = "failed";
				reason = failureReason(error);
			}
		}

		try {
			const settleState = createEffectContext({
				operationId,
				action: definition.action,
				capability: definition.capability,
				origin: input.origin,
				canonicalTarget: target,
				projectId,
				sessionId,
			});
			try {
				unitOfWork(
					store,
					(tx) => {
						updateAuditRow(
							settleState.context,
							tx,
							operationId,
							outcome,
							reason,
							now().toISOString(),
						);
					},
					hookOptions,
				);
			} finally {
				settleState.close();
			}
		} finally {
			permitState.close();
		}

		if (failure !== null) {
			throw failure;
		}
		return result;
	}

	function reserveExternal(
		operationName: string,
		input: EffectInput,
		reservedReason: string | null = null,
	): { readonly operationId: string } {
		const op = lookupOperation(operationName);
		if (op === null) {
			refuseImmediately(
				operationName,
				input,
				null,
				new BoundaryRefusal(
					"unknown_operation",
					"The operation is not in the operation catalog.",
					400,
				),
			);
		}
		const definition: OperationDefinition = op;
		if (!definition.allowedOrigins.includes(input.origin)) {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"origin_not_allowed",
					"The effect origin is not allowed for this operation.",
					403,
				),
			);
		}
		if (definition.mode !== "external") {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"operation_mode_mismatch",
					"The operation is not an external effect operation.",
					400,
				),
			);
		}
		if (isStopping?.() === true) {
			refuseImmediately(
				operationName,
				input,
				definition,
				new BoundaryRefusal(
					"daemon_stopping",
					"The daemon is stopping and no new effects may start.",
					503,
				),
			);
		}
		const target = definition.deriveTarget(input);
		const operationId = newOperationId();
		const createdAt = now().toISOString();
		const projectId = input.projectId ?? null;
		const sessionId = input.sessionId ?? null;
		const contextState = createEffectContext({
			operationId,
			action: definition.action,
			capability: definition.capability,
			origin: input.origin,
			canonicalTarget: target,
			projectId,
			sessionId,
		});
		try {
			unitOfWork(
				store,
				(tx) => {
					insertAuditRow(contextState.context, tx, {
						operationId,
						origin: input.origin,
						action: definition.action,
						target,
						grantId: null,
						outcome: "reserved",
						reason: reservedReason,
						createdAt,
						settledAt: null,
					});
				},
				hookOptions,
			);
		} finally {
			contextState.close();
		}
		return { operationId };
	}

	function settleReserved(
		operationId: string,
		outcome: AuditOutcome,
		reason: string | null,
		settledAt?: string,
	): number {
		const at = settledAt ?? now().toISOString();
		const contextState = createEffectContext({
			operationId,
			action: "owner.run_yourself",
			capability: "none",
			origin: "operator",
			canonicalTarget: `effect_audit:${operationId}`,
			projectId: null,
			sessionId: null,
		});
		try {
			return unitOfWork(
				store,
				(tx) => settleReservedAuditRow(contextState.context, tx, operationId, outcome, reason, at),
				hookOptions,
			);
		} finally {
			contextState.close();
		}
	}

	function ageReserved(maxAgeMs: number): number {
		const nowMs = now().getTime();
		const settledAt = now().toISOString();
		return unitOfWork(
			store,
			(tx) => {
				const rows = listAuditRowsByOutcome(tx, "reserved");
				let aged = 0;
				for (const row of rows) {
					const createdMs = Date.parse(row.createdAt);
					if (!Number.isFinite(createdMs) || createdMs > nowMs - maxAgeMs) {
						continue;
					}
					const contextState = createEffectContext({
						operationId: row.operationId,
						action: row.action,
						capability: "none",
						origin: row.origin,
						canonicalTarget: row.target,
						projectId: null,
						sessionId: null,
					});
					try {
						aged += settleReservedAuditRow(
							contextState.context,
							tx,
							row.operationId,
							"unknown",
							"reserved_expired",
							settledAt,
						);
					} finally {
						contextState.close();
					}
				}
				return aged;
			},
			hookOptions,
		);
	}

	function findEffect(operationId: string): EffectAuditRecord | null {
		return unitOfWork(store, (tx) => findAuditRow(tx, operationId));
	}

	function listEffects(): readonly EffectAuditRecord[] {
		return unitOfWork(store, (tx) => listAuditRows(tx));
	}

	function listUncertain(): readonly EffectAuditRecord[] {
		return unitOfWork(store, (tx) => listAuditRowsByOutcome(tx, "unknown"));
	}

	function recoverReserved(): number {
		const state = createEffectContext({
			operationId: newOperationId(),
			action: "effect.recover",
			capability: "none",
			origin: "system",
			canonicalTarget: "effect_audit:reserved",
			projectId: null,
			sessionId: null,
		});
		try {
			return unitOfWork(store, (tx) =>
				markReservedUnknown(state.context, tx, "daemon_restart", now().toISOString()),
			);
		} finally {
			state.close();
		}
	}

	return {
		run,
		runExternal,
		reserveExternal,
		settleReserved,
		ageReserved,
		findEffect,
		listEffects,
		listUncertain,
		recoverReserved,
	};
}

export function defaultNewOperationId(): string {
	return newPrefixedId("op");
}
