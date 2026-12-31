import type { GrantCapability } from "../../entities/authority";
import {
	approvalAllowedScopes,
	approvalToDto,
	countPendingApprovals,
	createApprovalOwners,
	currentApprovalRev,
	findApprovalById,
	listApprovedPendingDeliveryApprovals,
	listPendingApprovals,
	listRecentResolvedApprovals,
	nextApprovalRev,
	resolveApprovalConditional,
	updateApproval,
	type ApprovalDecision,
	type ApprovalOwner,
	type ApprovalOwners,
	type ApprovalRecord,
} from "../../entities/approval";
import { findSessionById } from "../../entities/session";
import type { Authority } from "../../entities/authority";
import type { EffectEligibility } from "../../shared/effect-context";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { newPrefixedId } from "../../shared/ids";
import type { Redactor } from "../../shared/redaction";
import {
	createSseHub,
	jsonSseFrame,
	type SseHub,
	type SseInitialSource,
	type SsePublishedEvent,
} from "../../shared/sse";
import { unitOfWork, type Store } from "../../shared/store";
import {
	ResolveApprovalRequestSchema as resolveApprovalRequestSchema,
	type Approval,
	type ApprovalListResponse,
	type ResolveApprovalRequest,
} from "@aurora/contracts";

export type ApprovalQueueLogger = (line: string) => void;

export type ApprovalQueueServiceDeps = {
	readonly store: Store;
	readonly authority: Authority;
	readonly owners?: ApprovalOwners;
	readonly redaction: Redactor;
	readonly hub?: SseHub;
	readonly effectEligibility?: EffectEligibility;
	readonly onApprovalChanged?: (sourceType: "session" | "factory_run", sourceId: string) => void;
	readonly now?: () => Date;
	readonly logger?: ApprovalQueueLogger;
};

type ApprovalContextShape = {
	readonly turnId?: string;
	readonly callId?: string;
	readonly tool?: string;
	readonly capability?: string;
	readonly target?: string;
	readonly preview?: string;
	readonly isolation?: string;
};

export type ApprovalQueueService = {
	listApprovals(status: "pending" | "all"): ApprovalListResponse;
	resolveApproval(id: string, input: ResolveApprovalRequest): Approval;
	openApprovalEvents(url: URL, requestSignal?: AbortSignal): Response;
	countPending(): number;
	hub: SseHub;
	close(deadlineMs: number): Promise<void>;
};

function isoNow(now: () => Date): string {
	return now().toISOString();
}

function parseApprovalContext(record: ApprovalRecord): ApprovalContextShape {
	try {
		const parsed = JSON.parse(record.contextJson) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		const raw = parsed as Record<string, unknown>;
		const context: {
			turnId?: string;
			callId?: string;
			tool?: string;
			capability?: string;
			target?: string;
			preview?: string;
			isolation?: string;
		} = {};
		if (typeof raw.turnId === "string") context.turnId = raw.turnId;
		if (typeof raw.callId === "string") context.callId = raw.callId;
		if (typeof raw.tool === "string") context.tool = raw.tool;
		if (typeof raw.capability === "string") context.capability = raw.capability;
		if (typeof raw.target === "string") context.target = raw.target;
		if (typeof raw.preview === "string") context.preview = raw.preview;
		if (typeof raw.isolation === "string") context.isolation = raw.isolation;
		return context;
	} catch {
		return {};
	}
}

function optionListed(record: ApprovalRecord, optionId: string): boolean {
	if (record.optionsJson === null) {
		return false;
	}
	try {
		const parsed = JSON.parse(record.optionsJson) as unknown;
		if (!Array.isArray(parsed)) {
			return false;
		}
		return parsed.some((option) => {
			if (typeof option === "string") {
				return option === optionId;
			}
			if (option !== null && typeof option === "object") {
				const id = (option as { id?: unknown }).id;
				return typeof id === "string" && id === optionId;
			}
			return false;
		});
	} catch {
		return false;
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function validCapability(value: string | undefined): value is GrantCapability {
	return (
		value === "read" ||
		value === "edit" ||
		value === "shell" ||
		value === "delivery" ||
		value === "merge"
	);
}

export function createApprovalQueueService(deps: ApprovalQueueServiceDeps): ApprovalQueueService {
	const { store, authority, redaction } = deps;
	const now = deps.now ?? (() => new Date());
	const logger = deps.logger ?? (() => {});
	const owners: ApprovalOwners = deps.owners ?? createApprovalOwners();
	const hub: SseHub = deps.hub ?? createSseHub({ redactor: redaction });
	const deliveries = new Set<Promise<void>>();
	let stopped = false;

	function logLine(line: string): void {
		logger(sanitizeMessage(redaction.redact(line)));
	}

	function publishResolved(record: ApprovalRecord): void {
		hub.publish("approvals", {
			event: "approval_resolved",
			data: approvalToDto(record),
			rev: record.rev,
		});
	}

	async function markDeliverySuccess(approvalId: string, attempts: number): Promise<void> {
		authority.run("approval.deliver", { origin: "system", approvalId }, (ctx, tx) => {
			const current = findApprovalById(tx, approvalId);
			if (current === null) {
				return;
			}
			const rev = nextApprovalRev(tx);
			updateApproval(ctx, tx, approvalId, {
				deliveryState: "delivered",
				deliveryAttempts: attempts,
				rev,
			});
		});
	}

	async function markDeliveryFailed(
		approval: ApprovalRecord,
		attempts: number,
		owner: ApprovalOwner | undefined,
	): Promise<void> {
		authority.run("approval.deliver", { origin: "system", approvalId: approval.id }, (ctx, tx) => {
			const current = findApprovalById(tx, approval.id);
			if (current === null) {
				return;
			}
			const rev = nextApprovalRev(tx);
			updateApproval(ctx, tx, approval.id, {
				deliveryState: "failed",
				deliveryAttempts: attempts,
				rev,
			});
			if (current.resolutionGrantId !== null) {
				const grantId = current.resolutionGrantId;
				authority.run(
					"grant.revoke.system",
					{ origin: "system", grantId },
					(gctx, gtx) => {
						authority.grants.revokeLive(gctx, gtx, grantId, isoNow(now));
					},
					tx,
				);
			}
			owner?.onDeliveryFailed?.(current, tx);
		});
	}

	function startDelivery(
		approval: ApprovalRecord,
		decision: ApprovalDecision,
		owner: ApprovalOwner | undefined,
	): void {
		const promise = (async (): Promise<void> => {
			const delays = [250, 1000];
			let attempts = 0;
			for (let attemptIndex = 0; attemptIndex < 3; attemptIndex += 1) {
				if (stopped) {
					return;
				}
				attempts += 1;
				let result: "delivered" | "failed" = "failed";
				if (owner !== undefined) {
					try {
						result = await owner.deliver(approval, decision);
					} catch {
						result = "failed";
					}
				}
				if (result === "delivered") {
					await markDeliverySuccess(approval.id, attempts);
					return;
				}
				if (attemptIndex + 1 < 3) {
					await sleep(delays[attemptIndex] ?? 1000);
				}
			}
			await markDeliveryFailed(approval, attempts, owner);
		})();
		deliveries.add(promise);
		void promise
			.catch((error: unknown) => {
				logLine(
					`approval_delivery_failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			})
			.finally(() => {
				deliveries.delete(promise);
			});
	}

	function listApprovals(status: "pending" | "all"): ApprovalListResponse {
		return unitOfWork(store, (tx) => {
			const pending = listPendingApprovals(tx);
			const pendingCount = countPendingApprovals(tx);
			const rev = currentApprovalRev(tx);
			const records =
				status === "pending"
					? pending
					: [...pending, ...listRecentResolvedApprovals(tx, 50)];
			return {
				approvals: records.map(approvalToDto),
				pendingCount,
				rev,
			};
		});
	}

	function resolveApproval(id: string, input: ResolveApprovalRequest): Approval {
		const early = unitOfWork(store, (tx) => findApprovalById(tx, id));
		if (early === null) {
			throw new AppError("approval_not_found", "The approval was not found.", 404);
		}
		if (early.status !== "pending") {
			throw new AppError(
				"approval_already_resolved",
				"The approval has already been resolved.",
				409,
				{ currentStatus: early.status },
			);
		}
		if ((early.actionDigest ?? "") !== input.digest) {
			throw new AppError(
				"approval_digest_mismatch",
				"The approval action changed since the card was shown.",
				409,
			);
		}
		if (input.action === "approve" && !early.inspectable) {
			throw new AppError(
				"approval_not_inspectable",
				"This action cannot be inspected safely and cannot be approved.",
				422,
			);
		}
		if (input.action === "reply" && input.note === undefined) {
			throw new AppError("note_required", "A reply requires a note.", 422);
		}
		if (input.optionId !== undefined && !optionListed(early, input.optionId)) {
			throw new AppError("unknown_option", "The selected option is not available.", 422);
		}
		const grantScope = input.grantScope ?? "once";
		const allowedScopes = approvalAllowedScopes(early);
		if (input.action === "approve" && !allowedScopes.includes(grantScope)) {
			throw new AppError(
				"grant_scope_unavailable",
				"The requested grant scope is not allowed for this approval.",
				422,
			);
		}
		const redactedNote = input.note === undefined ? null : redaction.redact(input.note);
		const createdAt = isoNow(now);
		const outcome = authority.run(
			"approval.resolve",
			{
				origin: "operator",
				approvalId: id,
				sessionId: early.sourceType === "session" ? early.sourceId : null,
			},
			(ctx, tx): { readonly kind: "resolved" | "expired"; readonly approval: ApprovalRecord } => {
				const current = findApprovalById(tx, id);
				if (current === null) {
					throw new AppError("approval_not_found", "The approval was not found.", 404);
				}
				if (current.status !== "pending") {
					throw new AppError(
						"approval_already_resolved",
						"The approval has already been resolved.",
						409,
						{ currentStatus: current.status },
					);
				}
				const contextShape = parseApprovalContext(current);
				if (current.sourceType === "session" && deps.effectEligibility !== undefined) {
					const turnId = current.sourceTurnId ?? contextShape.turnId ?? null;
					const generation = current.executorGeneration;
					const eligible =
						turnId !== null &&
						deps.effectEligibility.isEligible({
							sessionId: current.sourceId,
							turnId,
							generation,
						});
					if (!eligible) {
						const rev = nextApprovalRev(tx);
						resolveApprovalConditional(ctx, tx, id, {
							status: "expired",
							resolutionAction: null,
							resolutionNote: "turn_ended",
							rev,
							resolvedAt: createdAt,
						});
						const expired = findApprovalById(tx, id);
						if (expired === null) {
							throw new AppError("approval_not_found", "The approval was not found.", 404);
						}
						return { kind: "expired", approval: expired };
					}
				}
				let grantId: string | null = null;
				if (input.action === "approve") {
					const session =
						current.sourceType === "session"
							? findSessionById(tx, current.sourceId)
							: null;
					if (current.sourceType === "session" && session === null) {
						throw new AppError(
							"approval_already_resolved",
							"The approval session no longer exists.",
							409,
							{ currentStatus: "expired" },
						);
					}
					const capability = contextShape.capability;
					const target = contextShape.target;
					if (!validCapability(capability) || target === undefined) {
						throw new AppError(
							"invalid_request",
							"The approval context is missing its action details.",
							400,
						);
					}
					const projectId = session?.projectId ?? null;
					if (grantScope === "always" && projectId === null) {
						throw new AppError(
							"grant_scope_unavailable",
							"A project grant requires a project session.",
							422,
						);
					}
					const boundGrant = authority.mintSessionGrant(tx, {
						projectId,
						sessionId: current.sourceId,
						capability,
						scope: "once",
						provenance: "approval",
						boundApprovalId: current.id,
						boundTarget: target,
					});
					grantId = boundGrant.id;
					if (grantScope !== "once") {
						authority.mintSessionGrant(tx, {
							projectId,
							sessionId: grantScope === "always" ? null : current.sourceId,
							capability,
							scope: grantScope,
							provenance: "approval",
							boundApprovalId: null,
							boundTarget: null,
						});
					}
				}
				const rev = nextApprovalRev(tx);
				const nextStatus =
					input.action === "approve"
						? "approved"
						: input.action === "deny"
							? "denied"
							: "replied";
				const updatedFlag = resolveApprovalConditional(ctx, tx, id, {
					status: nextStatus,
					resolutionAction: input.action,
					resolutionNote: redactedNote,
					resolutionGrantId: grantId,
					deliveryState: "pending",
					deliveryAttempts: 0,
					rev,
					resolvedAt: createdAt,
				});
				if (!updatedFlag) {
					const race = findApprovalById(tx, id);
					throw new AppError(
						"approval_already_resolved",
						"The approval has already been resolved.",
						409,
						{ currentStatus: race?.status ?? "expired" },
					);
				}
				const updated = findApprovalById(tx, id);
				if (updated === null) {
					throw new AppError("approval_not_found", "The approval was not found.", 404);
				}
				return { kind: "resolved", approval: updated };
			},
			undefined,
		);
		if (outcome.kind === "expired") {
			publishResolved(outcome.approval);
			deps.onApprovalChanged?.(outcome.approval.sourceType, outcome.approval.sourceId);
			throw new AppError(
				"approval_already_resolved",
				"The approval is no longer eligible.",
				409,
				{ currentStatus: "expired" },
			);
		}
		const updated = outcome.approval;
		publishResolved(updated);
		deps.onApprovalChanged?.(updated.sourceType, updated.sourceId);
		const owner = owners.get(updated.sourceType);
		if (owner === undefined) {
			logLine("approval_owner_missing");
		}
		startDelivery(
			updated,
			{
				action: input.action,
				optionId: input.optionId,
				note: redactedNote ?? undefined,
				grantScope,
			},
			owner,
		);
		return approvalToDto(updated);
	}

	function openApprovalEvents(url: URL, requestSignal?: AbortSignal): Response {
		for (const key of url.searchParams.keys()) {
			if (key !== "") {
				throw new AppError("invalid_query", "The approval stream accepts no query parameters.", 400);
			}
		}
		const channel = hub.acquire("approvals");
		let attached = false;
		let readRev = 0;
		const early: SsePublishedEvent[] = [];
		const unsubscribe = hub.subscribe("approvals", (event) => {
			if (!attached) {
				early.push(event);
				return;
			}
			if (event.rev === undefined || event.rev > readRev) {
				channel.enqueuePublished(event);
			}
		});
		channel.setUnsubscribe(unsubscribe);
		try {
			const snapshot = unitOfWork(store, (tx) => {
				const pending = listPendingApprovals(tx);
				const pendingCount = countPendingApprovals(tx);
				const rev = currentApprovalRev(tx);
				return { approvals: pending.map(approvalToDto), pendingCount, rev };
			});
			readRev = snapshot.rev;
			channel.setLastRev(readRev);
			let snapshotSent = false;
			const source: SseInitialSource = {
				next() {
					if (snapshotSent) {
						return null;
					}
					snapshotSent = true;
					return jsonSseFrame(
						redaction,
						"snapshot",
						{ ...snapshot, rev: readRev },
						{ rev: readRev, exemptFrameCap: true },
					);
				},
			};
			channel.setInitialSource(source);
			attached = true;
			for (const event of early) {
				if (event.rev === undefined || event.rev > readRev) {
					channel.enqueuePublished(event);
				}
			}
			return channel.createResponse(requestSignal);
		} catch (error) {
			attached = true;
			channel.cancel();
			throw error;
		}
	}

	async function close(deadlineMs: number): Promise<void> {
		stopped = true;
		const remaining = Math.max(1, deadlineMs - Date.now());
		await Promise.race([
			Promise.allSettled(Array.from(deliveries)),
			sleep(remaining),
		]);
	}

	return {
		listApprovals,
		resolveApproval,
		openApprovalEvents,
		countPending() {
			return unitOfWork(store, (tx) => countPendingApprovals(tx));
		},
		hub,
		close,
	};
}

export function listApprovalsRoute(service: ApprovalQueueService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/approvals",
		allowedDetails: ["issues"],
		handler: ({ url }) => {
			for (const key of url.searchParams.keys()) {
				if (key !== "status") {
					throw new AppError("invalid_request", "The approvals query is invalid.", 400, {
						issues: [{ path: key, message: "Unknown query parameter." }],
					});
				}
			}
			const status = url.searchParams.get("status") ?? "pending";
			if (status !== "pending" && status !== "all") {
				throw new AppError("invalid_request", "The approvals query is invalid.", 400, {
					issues: [{ path: "status", message: "status must be pending or all." }],
				});
			}
			return jsonResponse(200, service.listApprovals(status));
		},
	};
}

export function resolveApprovalRoute(service: ApprovalQueueService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/approvals/:id/resolve",
		bodySchema: {
			safeParse(input: unknown) {
				return resolveApprovalRequestSchema.safeParse(input);
			},
		},
		allowedDetails: ["currentStatus", "issues"],
		handler: ({ params, body }) => {
			const input = body as ResolveApprovalRequest;
			return jsonResponse(200, { approval: service.resolveApproval(params.id ?? "", input) });
		},
	};
}

export function approvalEventsRoute(service: ApprovalQueueService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/approvals/events",
		mutating: false,
		stream: true,
		allowedDetails: [],
		handler: ({ url, request }) => service.openApprovalEvents(url, request.signal),
	};
}

export function listApprovedPendingDeliveryIdsForRecovery(store: Store): readonly string[] {
	return unitOfWork(store, (tx) =>
		listApprovedPendingDeliveryApprovals(tx).map((approval) => approval.id),
	);
}

export function createUnusedApprovalId(): string {
	return newPrefixedId("apr");
}
