import type { EffectContext } from "../../shared/effect-context";
import type { Store, TxScope } from "../../shared/store";
import { createEffectBoundary, defaultNewOperationId } from "./effect-boundary";
import type { EffectAuditRecord } from "./audit";
import type { EffectInput } from "./operations";
import { authorityMigrations } from "./migrations";

export type Authority = {
	run<T>(
		operationName: string,
		input: EffectInput,
		apply: (context: EffectContext, tx: TxScope) => T,
		tx?: TxScope,
	): T;
	listEffects(): readonly EffectAuditRecord[];
};

export type AuthorityOptions = {
	readonly store: Store;
	readonly now?: () => Date;
	readonly newOperationId?: () => string;
};

export function createAuthority(options: AuthorityOptions): Authority {
	const now = options.now ?? (() => new Date());
	const newOperationId = options.newOperationId ?? defaultNewOperationId;
	const boundary = createEffectBoundary({ store: options.store, now, newOperationId });
	return {
		run: boundary.run,
		listEffects: boundary.listEffects,
	};
}

export { authorityMigrations };
export { insertAuditRow, listAuditRows, updateAuditRow, type AuditInsert, type AuditOutcome, type EffectAuditRecord } from "./audit";
export { operationCatalog, lookupOperation, type EffectInput, type OperationDefinition } from "./operations";
export { createEffectBoundary, type EffectBoundaryOptions } from "./effect-boundary";
export type { AuthGrantRow, EffectAuditRow, GrantRequestRow } from "./schema";
