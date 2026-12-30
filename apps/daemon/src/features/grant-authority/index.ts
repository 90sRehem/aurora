import { createHash } from "node:crypto";
import {
	CreateGrantRequestSchema,
	type CreateGrantRequest,
	type GrantDto,
} from "@aurora/contracts";
import type { AuthGrant, Authority } from "../../entities/authority";
import type { ProjectRepository } from "../../entities/project";
import { findSessionById } from "../../entities/session";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { newPrefixedId } from "../../shared/ids";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { unitOfWork, type Store } from "../../shared/store";

export type GrantAuthorityDeps = {
	readonly store: Store;
	readonly projectRepository: ProjectRepository;
	readonly authority: Authority;
	readonly now?: () => Date;
	readonly logger?: (line: string) => void;
};

export type GrantAuthorityService = {
	create(input: CreateGrantRequest): GrantDto;
	revoke(id: string): { readonly revoked: true };
};

export function grantPayloadHash(input: CreateGrantRequest): string {
	const payload = JSON.stringify({
		capability: input.capability,
		projectId: input.projectId,
		scope: input.scope,
		sessionId: input.sessionId ?? null,
	});
	return createHash("sha256").update(payload).digest("hex");
}

function toDto(grant: AuthGrant): GrantDto {
	return {
		id: grant.id,
		scope: grant.scope,
		capability: grant.capability,
		projectId: grant.projectId,
		sessionId: grant.sessionId,
		spentAt: grant.spentAt,
		revokedAt: grant.revokedAt,
		createdAt: grant.createdAt,
		provenance: grant.provenance,
	};
}

export function createGrantAuthority(deps: GrantAuthorityDeps): GrantAuthorityService {
	const now = deps.now ?? (() => new Date());
	const { store, authority, projectRepository } = deps;
	const hookOptions =
		deps.logger === undefined
			? undefined
			: {
					onHookError(error: unknown): void {
						const message = error instanceof Error ? error.message : String(error);
						deps.logger?.(`audit_hook_failed: ${sanitizeMessage(message)}`);
					},
				};

	function create(input: CreateGrantRequest): GrantDto {
		if (input.capability === "merge" && input.scope !== "once") {
			throw new AppError(
				"merge_grant_scope",
				"Merge grants must use the once scope.",
				422,
			);
		}

		const hash = grantPayloadHash(input);
		const existingRequest = unitOfWork(store, (tx) =>
			authority.grants.findRequest(tx, input.requestId),
		);
		if (existingRequest !== null) {
			if (existingRequest.requestHash !== hash) {
				throw new AppError(
					"request_id_conflict",
					"The requestId was already used with a different payload.",
					409,
				);
			}
			const existingGrant = unitOfWork(store, (tx) =>
				authority.grants.findById(tx, existingRequest.grantId),
			);
			if (existingGrant === null) {
				throw new AppError("grant_not_found", "The recorded grant no longer exists.", 404);
			}
			return toDto(existingGrant);
		}

		const project = unitOfWork(store, (tx) =>
			projectRepository.findById(tx, input.projectId),
		);
		if (project === null) {
			throw new AppError("project_not_found", "The project was not found.", 404);
		}
		const sessionId = input.sessionId ?? null;
		if (input.scope === "session" && sessionId === null) {
			throw new AppError(
				"session_id_required",
				"A session-scoped grant requires a sessionId.",
				422,
			);
		}
		if (sessionId !== null) {
			const session = unitOfWork(store, (tx) => findSessionById(tx, sessionId));
			if (session === null) {
				throw new AppError("session_not_found", "The session was not found.", 404);
			}
			if (session.status === "closed") {
				throw new AppError("session_closed", "The session is closed.", 409);
			}
			if (session.projectId !== input.projectId) {
				throw new AppError(
					"session_project_mismatch",
					"The session belongs to a different project.",
					422,
				);
			}
		}

		const createdAt = now().toISOString();
		const grant = unitOfWork(
			store,
			(tx) =>
				authority.run(
					"grant.create",
					{ origin: "operator", projectId: input.projectId },
					(ctx, ctxTx) => {
						if (sessionId !== null) {
							const session = findSessionById(ctxTx, sessionId);
							if (session === null) {
								throw new AppError("session_not_found", "The session was not found.", 404);
							}
							if (session.status === "closed") {
								throw new AppError("session_closed", "The session is closed.", 409);
							}
						}
						if (input.scope === "always") {
							const existing = authority.grants.findLiveAlways(ctxTx, {
								capability: input.capability,
								projectId: input.projectId,
								sessionId,
							});
							if (existing !== null) {
								authority.grants.insertRequest(ctx, ctxTx, {
									requestId: input.requestId,
									requestHash: hash,
									grantId: existing.id,
									createdAt,
								});
								return existing;
							}
						}
						const created: AuthGrant = {
							id: newPrefixedId("grt"),
							scope: input.scope,
							capability: input.capability,
							projectId: input.projectId,
							sessionId,
							spentAt: null,
							revokedAt: null,
							createdAt,
							provenance: "manual",
							orphanSessionRef: null,
							boundTarget: null,
							boundApprovalId: null,
						};
						authority.grants.insert(ctx, ctxTx, created);
						authority.grants.insertRequest(ctx, ctxTx, {
							requestId: input.requestId,
							requestHash: hash,
							grantId: created.id,
							createdAt,
						});
						return created;
					},
					tx,
				),
			hookOptions,
		);
		return toDto(grant);
	}

	function revoke(id: string): { readonly revoked: true } {
		const existing = unitOfWork(store, (tx) => authority.grants.findById(tx, id));
		if (existing === null) {
			throw new AppError("grant_not_found", "The grant was not found.", 404);
		}
		if (existing.revokedAt !== null || existing.spentAt !== null) {
			return { revoked: true };
		}
		const revokedAt = now().toISOString();
		unitOfWork(
			store,
			(tx) => {
				authority.run(
					"grant.revoke",
					{ origin: "operator", grantId: id },
					(ctx, ctxTx) => {
						authority.grants.revokeLive(ctx, ctxTx, id, revokedAt);
					},
					tx,
				);
			},
			hookOptions,
		);
		return { revoked: true };
	}

	return { create, revoke };
}

export function grantCreateRoute(service: GrantAuthorityService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/grants",
		bodySchema: CreateGrantRequestSchema,
		handler: ({ body }) => {
			const input = body as CreateGrantRequest;
			return jsonResponse(201, { grant: service.create(input) });
		},
	};
}

export function grantRevokeRoute(service: GrantAuthorityService): RouteDefinition {
	return {
		method: "DELETE",
		path: "/api/grants/:id",
		handler: ({ params }) =>
			jsonResponse(200, service.revoke(params.id ?? "")),
	};
}
