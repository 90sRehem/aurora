import type { Approval, ApprovalResolutionAction } from "@aurora/contracts";
import type { ApprovalRecord } from "./repository";

export function approvalToDto(record: ApprovalRecord): Approval {
	let options: unknown[] | null = null;
	if (record.optionsJson !== null) {
		try {
			const parsed = JSON.parse(record.optionsJson) as unknown;
			options = Array.isArray(parsed) ? parsed : null;
		} catch {
			options = null;
		}
	}
	let preview = "";
	let isolation = "none";
	try {
		const context = JSON.parse(record.contextJson) as unknown;
		if (context !== null && typeof context === "object" && !Array.isArray(context)) {
			const recordContext = context as { preview?: unknown; isolation?: unknown };
			if (typeof recordContext.preview === "string") {
				preview = recordContext.preview;
			}
			if (typeof recordContext.isolation === "string") {
				isolation = recordContext.isolation;
			}
		}
	} catch {
		// Keep empty preview when context is malformed.
	}
	return {
		id: record.id,
		kind: record.kind,
		sourceType: record.sourceType,
		sourceId: record.sourceId,
		sourceTurnId: record.sourceTurnId,
		title: record.title,
		prompt: record.prompt,
		options,
		preview,
		inspectable: record.inspectable,
		isolation,
		status: record.status,
		resolutionAction: record.resolutionAction as ApprovalResolutionAction | null,
		resolutionNote: record.resolutionNote,
		resolvedAt: record.resolvedAt,
		createdAt: record.createdAt,
		rev: record.rev,
	};
}
