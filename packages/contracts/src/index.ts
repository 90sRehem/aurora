import { z } from "zod";

export const PROTOCOL_VERSION = 1;

export const DEFAULT_DAEMON_PORT = 47615;

export const DiscoveryRecordSchema = z.strictObject({
	instanceId: z.string().min(1),
	pid: z.number().int().positive(),
	port: z.number().int().min(0).max(65535),
	protocolVersion: z.number().int(),
	token: z.string().min(1),
	startedAt: z.string().min(1),
});

export type DiscoveryRecord = z.infer<typeof DiscoveryRecordSchema>;

export const HealthResponseSchema = z.strictObject({
	status: z.literal("ok"),
	protocolVersion: z.number().int(),
	instanceId: z.string().min(1),
	pid: z.number().int().positive(),
	uptimeMs: z.number().int().nonnegative(),
	activeSessions: z.number().int().nonnegative(),
	pendingApprovals: z.number().int().nonnegative(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const StopRequestSchema = z.strictObject({
	force: z.boolean().optional(),
});

export type StopRequest = z.infer<typeof StopRequestSchema>;

export const ApprovalPolicySchema = z.enum(["ask", "auto_workspace"]);
export type ApprovalPolicy = z.infer<typeof ApprovalPolicySchema>;

export const ProjectStatusSchema = z.enum(["active", "paused", "archived"]);
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>;

export const ProjectSchema = z.strictObject({
	id: z.string(),
	name: z.string(),
	rootPath: z.string(),
	defaultBranch: z.string(),
	approvalPolicy: ApprovalPolicySchema,
	status: ProjectStatusSchema,
	createdAt: z.string(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const CreateProjectRequestSchema = z.strictObject({
	name: z.string(),
	rootPath: z.string(),
	defaultBranch: z.string().optional(),
	approvalPolicy: ApprovalPolicySchema.optional(),
});
export type CreateProjectRequest = z.infer<typeof CreateProjectRequestSchema>;

export const ProjectListResponseSchema = z.strictObject({
	projects: z.array(ProjectSchema),
});

export const ProjectResponseSchema = z.strictObject({
	project: ProjectSchema,
});

export const GrantScopeSchema = z.enum(["once", "session", "always"]);
export type GrantScope = z.infer<typeof GrantScopeSchema>;

export const GrantCapabilitySchema = z.enum(["read", "edit", "shell", "delivery", "merge"]);
export type GrantCapability = z.infer<typeof GrantCapabilitySchema>;

export const GrantSchema = z.strictObject({
	id: z.string(),
	scope: GrantScopeSchema,
	capability: GrantCapabilitySchema,
	projectId: z.string().nullable(),
	sessionId: z.string().nullable(),
	spentAt: z.string().nullable(),
	revokedAt: z.string().nullable(),
	createdAt: z.string(),
});
export type GrantDto = z.infer<typeof GrantSchema>;

export const CreateGrantRequestSchema = z.strictObject({
	requestId: z.string().min(8).max(128),
	scope: GrantScopeSchema,
	capability: GrantCapabilitySchema,
	projectId: z.string().min(1),
	sessionId: z.string().min(1).optional(),
});
export type CreateGrantRequest = z.infer<typeof CreateGrantRequestSchema>;

export const GrantResponseSchema = z.strictObject({ grant: GrantSchema });

export const RevokeGrantResponseSchema = z.strictObject({ revoked: z.literal(true) });

export type ContractsPackage = "@aurora/contracts";
