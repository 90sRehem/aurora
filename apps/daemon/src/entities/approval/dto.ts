import type { Approval, ApprovalResolutionAction, GrantScope } from "@aurora/contracts";
import type { ApprovalRecord } from "./repository";

type ParsedContext = {
	readonly preview: string;
	readonly isolation: string;
	readonly capability: string | null;
	readonly projectId: string | null;
	readonly allowedScopes: readonly GrantScope[] | null;
	readonly root: { readonly kind: "worktree" | "project" | "cwd"; readonly path: string } | null;
};

function parseContext(record: ApprovalRecord): ParsedContext {
	let preview = "";
	let isolation = "none";
	let capability: string | null = null;
	let projectId: string | null = null;
	let allowedScopes: readonly GrantScope[] | null = null;
	let root: ParsedContext["root"] = null;
	try {
		const context = JSON.parse(record.contextJson) as unknown;
		if (context !== null && typeof context === "object" && !Array.isArray(context)) {
			const raw = context as Record<string, unknown>;
			if (typeof raw.preview === "string") preview = raw.preview;
			if (typeof raw.isolation === "string") isolation = raw.isolation;
			if (typeof raw.capability === "string") capability = raw.capability;
			if (typeof raw.projectId === "string") projectId = raw.projectId;
			if (Array.isArray(raw.allowedScopes)) {
				const scopes = raw.allowedScopes.filter(
					(value): value is GrantScope =>
						value === "once" || value === "session" || value === "always",
				);
				allowedScopes = scopes;
			}
			if (raw.root !== null && typeof raw.root === "object" && !Array.isArray(raw.root)) {
				const rawRoot = raw.root as Record<string, unknown>;
				if (
					(rawRoot.kind === "worktree" || rawRoot.kind === "project" || rawRoot.kind === "cwd") &&
					typeof rawRoot.path === "string"
				) {
					root = { kind: rawRoot.kind, path: rawRoot.path };
				}
			}
		}
	} catch {
		// Keep defaults when context is malformed.
	}
	return { preview, isolation, capability, projectId, allowedScopes, root };
}

export function approvalAllowedScopes(record: ApprovalRecord): readonly GrantScope[] {
	const parsed = parseContext(record);
	let allowedScopes: GrantScope[] =
		parsed.allowedScopes === null ? [] : [...parsed.allowedScopes];
	if (allowedScopes.length === 0) {
		if (parsed.capability === "shell") {
			allowedScopes = ["once"];
		} else if (parsed.capability === "read" || parsed.capability === "edit") {
			allowedScopes = parsed.projectId === null ? ["once"] : ["once", "session"];
		} else {
			allowedScopes = ["once"];
		}
	}
	return allowedScopes;
}

export function approvalToDto(record: ApprovalRecord): Approval {
	const parsed = parseContext(record);
	let options: unknown[] | null = null;
	if (record.optionsJson !== null) {
		try {
			const rawOptions = JSON.parse(record.optionsJson) as unknown;
			options = Array.isArray(rawOptions) ? rawOptions : null;
		} catch {
			options = null;
		}
	}
	const allowedScopes = [...approvalAllowedScopes(record)];
	const root = parsed.root ?? { kind: "project" as const, path: "" };
	return {
		id: record.id,
		kind: record.kind,
		sourceType: record.sourceType,
		sourceId: record.sourceId,
		sourceTurnId: record.sourceTurnId,
		title: record.title,
		prompt: record.prompt,
		options,
		preview: parsed.preview,
		inspectable: record.inspectable,
		isolation: parsed.isolation,
		status: record.status,
		resolutionAction: record.resolutionAction as ApprovalResolutionAction | null,
		resolutionNote: record.resolutionNote,
		resolvedAt: record.resolvedAt,
		createdAt: record.createdAt,
		rev: record.rev,
		allowedScopes,
		root,
		digest: record.actionDigest ?? "",
	};
}
