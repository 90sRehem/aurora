import { createEffectContext, type EffectContext } from "../../shared/effect-context";
import { AppError } from "../../shared/errors";
import { newPrefixedId } from "../../shared/ids";
import { unitOfWork, type Store, type TxScope } from "../../shared/store";
import {
	insertAuditRow,
	listAuditRows,
	type AuditInsert,
	type EffectAuditRecord,
} from "./audit";
import { lookupOperation, type EffectInput, type OperationDefinition } from "./operations";

export type EffectBoundaryOptions = {
	readonly store: Store;
	readonly now: () => Date;
	readonly newOperationId: () => string;
};

function isThenable(value: unknown): boolean {
	return (
		value !== null &&
		(typeof value === "object" || typeof value === "function") &&
		typeof (value as { then?: unknown }).then === "function"
	);
}

function withInternalContext<T>(
	init: {
		readonly operationId: string;
		readonly action: string;
		readonly origin: EffectInput["origin"];
		readonly target: string;
		readonly projectId: string | null;
		readonly sessionId: string | null;
	},
	fn: (context: EffectContext) => T,
): T {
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

function safeTarget(op: OperationDefinition | null, operationName: string, input: EffectInput): string {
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

export function createEffectBoundary(options: EffectBoundaryOptions): {
	run<T>(
		operationName: string,
		input: EffectInput,
		apply: (context: EffectContext, tx: TxScope) => T,
		tx?: TxScope,
	): T;
	listEffects(): readonly EffectAuditRecord[];
} {
	const { store, now, newOperationId } = options;

	function writeInOwnTransaction(row: AuditInsert): void {
		unitOfWork(store, (tx) => {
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
		});
	}

	function recordRefusal(
		outerTx: TxScope | undefined,
		operationName: string,
		input: EffectInput,
		op: OperationDefinition | null,
		reason: string,
		message: string,
		status: number,
	): never {
		const at = now().toISOString();
		const row: AuditInsert = {
			operationId: newOperationId(),
			origin: input.origin,
			action: op?.action ?? operationName,
			target: safeTarget(op, operationName, input),
			grantId: null,
			outcome: "refused",
			reason,
			createdAt: at,
			settledAt: at,
		};
		if (outerTx !== undefined) {
			outerTx.afterRollback(() => {
				writeInOwnTransaction(row);
			});
		} else {
			writeInOwnTransaction(row);
		}
		throw new AppError(reason, message, status);
	}

	function run<T>(
		operationName: string,
		input: EffectInput,
		apply: (context: EffectContext, tx: TxScope) => T,
		outerTx?: TxScope,
	): T {
		const op = lookupOperation(operationName);
		if (op === null) {
			recordRefusal(
				outerTx,
				operationName,
				input,
				null,
				"unknown_operation",
				"The operation is not in the operation catalog.",
				400,
			);
		}
		const definition: OperationDefinition = op;
		if (!definition.allowedOrigins.includes(input.origin)) {
			recordRefusal(
				outerTx,
				operationName,
				input,
				definition,
				"origin_not_allowed",
				"The effect origin is not allowed for this operation.",
				403,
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
			let failure: unknown = null;
			scope.afterRollback(() => {
				const at = now().toISOString();
				const reason =
					failure instanceof AppError
						? failure.code
						: failure instanceof Error
							? failure.name
							: "failed";
				writeInOwnTransaction({
					operationId,
					origin: input.origin,
					action: definition.action,
					target,
					grantId: null,
					outcome: "failed",
					reason,
					createdAt,
					settledAt: at,
				});
			});

			try {
				insertAuditRow(contextState.context, scope, {
					operationId,
					origin: input.origin,
					action: definition.action,
					target,
					grantId: null,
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
			return outerTx !== undefined ? execute(outerTx) : unitOfWork(store, execute);
		} finally {
			contextState.close();
		}
	}

	function listEffects(): readonly EffectAuditRecord[] {
		return unitOfWork(store, (tx) => listAuditRows(tx));
	}

	return { run, listEffects };
}

export function defaultNewOperationId(): string {
	return newPrefixedId("op");
}
