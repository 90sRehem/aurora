import {
	CreateProjectRequestSchema,
	type CreateProjectRequest,
	type Project as ProjectDto,
} from "@aurora/contracts";
import type { Authority } from "../../entities/authority";
import {
	createProjectRepository,
	type NewProject,
	type ProjectRepository,
} from "../../entities/project";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { isValidBranchName, validateGitRoot } from "../../shared/git";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { newPrefixedId } from "../../shared/ids";
import { unitOfWork, type Store } from "../../shared/store";

export type RegisterProjectOptions = {
	readonly afterInsert?: () => void;
};

export type RegisterProjectService = {
	register(input: CreateProjectRequest, options?: RegisterProjectOptions): ProjectDto;
	list(): readonly ProjectDto[];
};

export type RegisterProjectServiceDeps = {
	readonly store: Store;
	readonly repository: ProjectRepository;
	readonly authority: Authority;
	readonly now?: () => Date;
	readonly logger?: (line: string) => void;
};

type FieldIssue = { readonly path: string; readonly message: string };

function hasControlCharacter(value: string): boolean {
	for (const character of value) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			return true;
		}
	}
	return false;
}

function validateFields(input: CreateProjectRequest): {
	name: string;
	defaultBranch: string;
	approvalPolicy: "ask" | "auto_workspace";
} {
	const issues: FieldIssue[] = [];
	const trimmedName = input.name.trim();
	if (hasControlCharacter(input.name)) {
		issues.push({ path: "name", message: "Name must not contain control characters." });
	}
	if (trimmedName === "") {
		issues.push({ path: "name", message: "Name must not be empty." });
	} else if (Array.from(trimmedName).length > 160) {
		issues.push({ path: "name", message: "Name must be at most 160 characters." });
	}

	const defaultBranch = input.defaultBranch ?? "main";
	if (hasControlCharacter(defaultBranch) || !isValidBranchName(defaultBranch)) {
		issues.push({ path: "defaultBranch", message: "Default branch is not a valid branch name." });
	}

	const approvalPolicy = input.approvalPolicy ?? "ask";
	if (approvalPolicy !== "ask" && approvalPolicy !== "auto_workspace") {
		issues.push({
			path: "approvalPolicy",
			message: "Approval policy must be ask or auto_workspace.",
		});
	}

	if (issues.length > 0) {
		throw new AppError("invalid_request", "The project fields are invalid.", 400, { issues });
	}
	return { name: trimmedName, defaultBranch, approvalPolicy };
}

function toDto(project: NewProject): ProjectDto {
	return {
		id: project.id,
		name: project.name,
		rootPath: project.rootPath,
		defaultBranch: project.defaultBranch,
		approvalPolicy: project.approvalPolicy,
		status: "active",
		createdAt: project.createdAt,
	};
}

export function createRegisterProjectService(
	deps: RegisterProjectServiceDeps,
): RegisterProjectService {
	const now = deps.now ?? (() => new Date());
	const hookOptions =
		deps.logger === undefined
			? undefined
			: {
					onHookError(error: unknown): void {
						const message = error instanceof Error ? error.message : String(error);
						deps.logger?.(`audit_hook_failed: ${sanitizeMessage(message)}`);
					},
				};

	function register(
		input: CreateProjectRequest,
		options: RegisterProjectOptions = {},
	): ProjectDto {
		const fields = validateFields(input);
		const root = validateGitRoot(input.rootPath);
		if (!root.ok) {
			throw new AppError(
				"invalid_project_path",
				"The project path is not a valid git repository root.",
				400,
				{ reason: root.reason },
			);
		}

		const existingName = unitOfWork(deps.store, (tx) =>
			deps.repository.findByName(tx, fields.name),
		);
		if (existingName !== null) {
			throw new AppError("project_name_taken", "A project with that name already exists.", 409);
		}
		const existingPath = unitOfWork(deps.store, (tx) =>
			deps.repository.findByRootPath(tx, root.realPath),
		);
		if (existingPath !== null) {
			throw new AppError("project_path_taken", "A project with that path already exists.", 409);
		}

		const record: NewProject = {
			id: newPrefixedId("prj"),
			name: fields.name,
			rootPath: root.realPath,
			rootIdentity: root.rootIdentity,
			defaultBranch: fields.defaultBranch,
			approvalPolicy: fields.approvalPolicy,
			createdAt: now().toISOString(),
		};

		const created = unitOfWork(
			deps.store,
			(tx) =>
				deps.authority.run(
					"project.register",
					{ origin: "operator", projectId: record.id },
					(ctx, ctxTx) => {
						deps.repository.insert(ctx, ctxTx, record);
						options.afterInsert?.();
						return record;
					},
					tx,
				),
			hookOptions,
		);
		return toDto(created);
	}

	function list(): readonly ProjectDto[] {
		const rows = unitOfWork(deps.store, (tx) => deps.repository.list(tx));
		return rows.map((row) => ({
			id: row.id,
			name: row.name,
			rootPath: row.rootPath,
			defaultBranch: row.defaultBranch,
			approvalPolicy: row.approvalPolicy,
			status: row.status,
			createdAt: row.createdAt,
		}));
	}

	return { register, list };
}

export function createRegisterProject(deps: {
	readonly store: Store;
	readonly authority: Authority;
	readonly now?: () => Date;
	readonly logger?: (line: string) => void;
}): RegisterProjectService {
	return createRegisterProjectService({
		store: deps.store,
		repository: createProjectRepository(),
		authority: deps.authority,
		now: deps.now,
		logger: deps.logger,
	});
}

export function listProjectsRoute(service: RegisterProjectService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/projects",
		handler: () => jsonResponse(200, { projects: service.list() }),
	};
}

export function registerProjectRoute(service: RegisterProjectService): RouteDefinition {
	return {
		method: "POST",
		path: "/api/projects",
		bodySchema: CreateProjectRequestSchema,
		handler: ({ body }) => {
			const input = body as CreateProjectRequest;
			return jsonResponse(201, { project: service.register(input) });
		},
	};
}
