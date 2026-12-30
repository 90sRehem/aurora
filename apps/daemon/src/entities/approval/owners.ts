import type { TxScope } from "../../shared/store";
import type { ApprovalRecord } from "./repository";

export type ApprovalDecision = {
	readonly action: "approve" | "deny" | "reply";
	readonly optionId?: string;
	readonly note?: string;
	readonly grantScope?: "once" | "session" | "always";
};

export type ApprovalOwner = {
	deliver(approval: ApprovalRecord, decision: ApprovalDecision): Promise<"delivered" | "failed">;
	expire?(approval: ApprovalRecord): void;
	onDeliveryFailed?(approval: ApprovalRecord, outerTx?: TxScope): void;
};

export type ApprovalOwners = {
	register(sourceType: ApprovalRecord["sourceType"], owner: ApprovalOwner): () => void;
	get(sourceType: ApprovalRecord["sourceType"]): ApprovalOwner | undefined;
};

export function createApprovalOwners(): ApprovalOwners {
	const owners = new Map<ApprovalRecord["sourceType"], ApprovalOwner>();
	return {
		register(sourceType, owner) {
			owners.set(sourceType, owner);
			return () => {
				if (owners.get(sourceType) === owner) {
					owners.delete(sourceType);
				}
			};
		},
		get(sourceType) {
			return owners.get(sourceType);
		},
	};
}
