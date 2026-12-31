import { z } from "zod";

export const PROTOCOL_VERSION = 2;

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

export const GrantProvenanceSchema = z.enum([
	"manual",
	"session_default",
	"approval",
	"auto_mode",
]);
export type GrantProvenance = z.infer<typeof GrantProvenanceSchema>;

export const GrantSchema = z.strictObject({
	id: z.string(),
	scope: GrantScopeSchema,
	capability: GrantCapabilitySchema,
	projectId: z.string().nullable(),
	sessionId: z.string().nullable(),
	spentAt: z.string().nullable(),
	revokedAt: z.string().nullable(),
	createdAt: z.string(),
	provenance: GrantProvenanceSchema,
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

const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const ThemeNameSchema = z.enum([
	"omarchy",
	"catppuccin-mocha",
	"catppuccin-latte",
	"kanagawa-wave",
]);
export type ThemeName = z.infer<typeof ThemeNameSchema>;

export const BackgroundSettingSchema = z.union([
	z.literal("off"),
	z.literal("theme"),
	HexColorSchema,
]);
export type BackgroundSetting = z.infer<typeof BackgroundSettingSchema>;

export const SurfaceBackgroundSchema = z.union([
	z.literal(""),
	z.literal("off"),
	z.literal("theme"),
	HexColorSchema,
]);
export type SurfaceBackground = z.infer<typeof SurfaceBackgroundSchema>;

export const ThemeModeSchema = z.enum(["dark", "light"]);
export type ThemeMode = z.infer<typeof ThemeModeSchema>;

export const ThemePaletteSchema = z.strictObject({
	bg: HexColorSchema,
	bgAlt: HexColorSchema,
	surface: HexColorSchema,
	surfaceAlt: HexColorSchema,
	border: HexColorSchema,
	borderMuted: HexColorSchema,
	fg: HexColorSchema,
	fgMuted: HexColorSchema,
	fgDim: HexColorSchema,
	accent: HexColorSchema,
	selectionBg: HexColorSchema,
	selectionFg: HexColorSchema,
	success: HexColorSchema,
	warning: HexColorSchema,
	error: HexColorSchema,
	info: HexColorSchema,
	diffAdded: HexColorSchema,
	diffRemoved: HexColorSchema,
});
export type ThemePalette = z.infer<typeof ThemePaletteSchema>;

export const ThemeManifestSchema = z.strictObject({
	name: z.string().min(1),
	mode: ThemeModeSchema,
	palette: ThemePaletteSchema,
});
export type ThemeManifest = z.infer<typeof ThemeManifestSchema>;

export const ConfigErrorCodeSchema = z.enum([
	"config_invalid",
	"omarchy_theme_invalid",
	"omarchy_template_missing",
	"omarchy_theme_unavailable",
]);
export type ConfigErrorCode = z.infer<typeof ConfigErrorCodeSchema>;

export const ConfigErrorSchema = z.strictObject({
	code: ConfigErrorCodeSchema,
	message: z.string(),
	key: z.string().optional(),
	line: z.number().int().optional(),
	column: z.number().int().optional(),
});
export type ConfigError = z.infer<typeof ConfigErrorSchema>;

export const ThemeSourceSchema = z.enum(["preset", "omarchy", "fallback"]);
export type ThemeSource = z.infer<typeof ThemeSourceSchema>;

export const ThemeViewSchema = z.strictObject({
	activeTheme: z.string(),
	name: z.string().min(1),
	source: ThemeSourceSchema,
	mode: ThemeModeSchema,
	palette: ThemePaletteSchema,
	backgroundMode: z.string(),
	error: ConfigErrorSchema.nullable(),
});
export type ThemeView = z.infer<typeof ThemeViewSchema>;

const SidebarSurfaceSchema = z.strictObject({
	background: SurfaceBackgroundSchema,
	visible: z.boolean(),
	width: z.number().int().min(20).max(80),
});
export type SidebarSurface = z.infer<typeof SidebarSurfaceSchema>;

export const BackgroundSurfacesSchema = z.strictObject({
	sidebar: z.strictObject({
		left: SidebarSurfaceSchema,
		right: SidebarSurfaceSchema,
	}),
	center: z.strictObject({ background: SurfaceBackgroundSchema }),
	status_bar: z.strictObject({ background: SurfaceBackgroundSchema }),
});
export type BackgroundSurfaces = z.infer<typeof BackgroundSurfacesSchema>;

export const BackgroundViewSchema = z.strictObject({
	mode: z.string(),
	resolved: z.string().nullable(),
	surfaces: BackgroundSurfacesSchema,
});

export const LeaderUiSchema = z.enum(["both", "hints", "which-key"]);
export type LeaderUi = z.infer<typeof LeaderUiSchema>;

export const WorkspaceViewSchema = z.strictObject({
	projectsRoot: z.string(),
});
export const UiViewSchema = z.strictObject({
	leaderUi: LeaderUiSchema,
	terminalTimeoutSeconds: z.number().int(),
});
export type WorkspaceView = z.infer<typeof WorkspaceViewSchema>;
export type UiView = z.infer<typeof UiViewSchema>;

export const ConfigViewSchema = z.strictObject({
	revision: z.number().int(),
	theme: ThemeViewSchema,
	background: BackgroundViewSchema,
	keymap: z.record(z.string(), z.record(z.string(), z.array(z.string()))),
	workspace: WorkspaceViewSchema,
	ui: UiViewSchema,
	overrideActive: z.boolean(),
	errors: z.array(ConfigErrorSchema),
});
export type ConfigView = z.infer<typeof ConfigViewSchema>;

export const UpdateThemeRequestSchema = z.strictObject({
	theme: ThemeNameSchema,
	backgroundMode: BackgroundSettingSchema,
});
export type UpdateThemeRequest = z.infer<typeof UpdateThemeRequestSchema>;

export const UpdateThemeResponseSchema = z.strictObject({
	activeTheme: z.string(),
	palette: ThemePaletteSchema,
});
export type UpdateThemeResponse = z.infer<typeof UpdateThemeResponseSchema>;

const SidebarConfigSchema = z.strictObject({
	background: SurfaceBackgroundSchema.optional(),
	visible: z.boolean().optional(),
	width: z.number().int().min(20).max(80).optional(),
});

export const ConfigFileSchema = z.strictObject({
	theme: ThemeNameSchema.optional(),
	appearance: z
		.strictObject({
			background: BackgroundSettingSchema.optional(),
			sidebar: z
				.strictObject({
					left: SidebarConfigSchema.optional(),
					right: SidebarConfigSchema.optional(),
				})
				.optional(),
			center: z
				.strictObject({ background: SurfaceBackgroundSchema.optional() })
				.optional(),
			status_bar: z
				.strictObject({ background: SurfaceBackgroundSchema.optional() })
				.optional(),
		})
		.optional(),
	keybindings: z.record(z.string(), z.unknown()).optional(),
	workspace: z
		.strictObject({
			projects_root: z.string().optional(),
		})
		.optional(),
	ui: z
		.strictObject({
			leader_ui: z.string().optional(),
			terminal_timeout_seconds: z.number().optional(),
		})
		.optional(),
	sessions: z
		.strictObject({
			silent_after_seconds: z.number().optional(),
		})
		.optional(),
	worktrees: z
		.strictObject({
			disposable_ignored: z.array(z.string()).optional(),
			disposable_policy: z.string().optional(),
		})
		.optional(),
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export const DEFAULT_PROJECTS_ROOT = "~/Projects";
export const DEFAULT_LEADER_UI = "both";
export const DEFAULT_TERMINAL_TIMEOUT_SECONDS = 600;
export const DEFAULT_SILENT_AFTER_SECONDS = 120;
export const DEFAULT_DISPOSABLE_POLICY = "clean";
export const DEFAULT_DISPOSABLE_IGNORED = [
	"node_modules",
	".turbo",
	".next",
	".nuxt",
	".svelte-kit",
	".parcel-cache",
	".vite",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
] as const;

export type ContractsPackage = "@aurora/contracts";

export const DEFAULT_SESSION_MODEL = "opencode-go/deepseek-v4.1-flash";
export const DEFAULT_SESSION_THINKING_LEVEL = "high";
export const SESSION_MODEL_REF_PATTERN =
	/^[a-z0-9][a-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const ThinkingLevelSchema = z.enum(["off", "low", "medium", "high"]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const PermissionModeSchema = z.enum(["ask", "auto"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const SessionStatusSchema = z.enum(["open", "closed"]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;

export const ExecutorStateSchema = z.enum(["ready", "forking", "diverged"]);
export type ExecutorState = z.infer<typeof ExecutorStateSchema>;

export const AgentStateSchema = z.enum([
	"working",
	"silent",
	"needs_input",
	"done",
	"idle",
	"errored",
	"limit_reached",
]);
export type AgentState = z.infer<typeof AgentStateSchema>;

export const ContextZoneSchema = z.enum(["smart", "warm", "dumb"]);
export const ContextViewSchema = z.strictObject({
	tokens: z.number().int().nonnegative(),
	window: z.number().int().positive(),
	percent: z.number().int().nonnegative(),
	zone: ContextZoneSchema,
});
export type SessionContextView = z.infer<typeof ContextViewSchema>;

export const WorktreeProviderSchema = z.enum(["fob", "git"]);
export const WorktreeStateSchema = z.enum([
	"leased",
	"releasing",
	"discarding",
	"released",
	"preserved",
	"lost",
]);
export const WorktreeViewSchema = z.strictObject({
	provider: WorktreeProviderSchema,
	path: z.string(),
	label: z.string(),
	state: WorktreeStateSchema,
	reason: z.string().nullable(),
});
export type WorktreeView = z.infer<typeof WorktreeViewSchema>;

export const SessionSchema = z.strictObject({
	id: z.string(),
	projectId: z.string().nullable(),
	cwd: z.string(),
	title: z.string(),
	modelRef: z.string(),
	thinkingLevel: ThinkingLevelSchema,
	permissionMode: PermissionModeSchema,
	status: SessionStatusSchema,
	executorState: ExecutorStateSchema,
	forkedFromSessionId: z.string().nullable(),
	forkedAtSeq: z.number().int().nullable(),
	headSeq: z.number().int().nonnegative(),
	activeTurnId: z.string().nullable(),
	lastActiveAt: z.string(),
	createdAt: z.string(),
	closedAt: z.string().nullable(),
	settled: z.boolean(),
	agentState: AgentStateSchema,
	context: ContextViewSchema.nullable(),
	worktree: WorktreeViewSchema.nullable(),
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionRequestSchema = z.strictObject({
	projectId: z.string().min(1).optional(),
	cwd: z.string().min(1).optional(),
	title: z.string().min(1).max(160).optional(),
	modelRef: z.string().regex(SESSION_MODEL_REF_PATTERN).optional(),
	thinkingLevel: ThinkingLevelSchema.optional(),
	worktree: z.enum(["none", "isolated"]).optional(),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const UpdateSessionRequestSchema = z
	.strictObject({
		title: z.string().min(1).max(160).optional(),
		modelRef: z.string().regex(SESSION_MODEL_REF_PATTERN).optional(),
		thinkingLevel: ThinkingLevelSchema.optional(),
		permissionMode: PermissionModeSchema.optional(),
		settled: z.boolean().optional(),
	})
	.refine((value) => Object.keys(value).length > 0, {
		message: "At least one field is required.",
	});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const SessionResponseSchema = z.strictObject({ session: SessionSchema });
export const SessionListResponseSchema = z.strictObject({ sessions: z.array(SessionSchema) });

export const HandoffRequestSchema = z.strictObject({
	requestId: z.string().min(8).max(128),
});
export type HandoffRequest = z.infer<typeof HandoffRequestSchema>;

export const HandoffResponseSchema = z.strictObject({ turnId: z.string().min(1) });
export type HandoffResponse = z.infer<typeof HandoffResponseSchema>;

export const ModelInfoSchema = z.strictObject({
	ref: z.string().min(1),
	name: z.string(),
	provider: z.string().min(1),
	contextWindow: z.number().int().positive(),
	reasoning: z.boolean(),
	thinkingLevels: z.array(z.enum(["low", "medium", "high"])),
	available: z.boolean(),
});
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

export const ModelListResponseSchema = z.strictObject({ models: z.array(ModelInfoSchema) });
export type ModelListResponse = z.infer<typeof ModelListResponseSchema>;

export const WorktreeReleaseRequestSchema = z.strictObject({
	discardIgnored: z.boolean().optional(),
	confirmDigest: z.string().min(1).optional(),
});
export type WorktreeReleaseRequest = z.infer<typeof WorktreeReleaseRequestSchema>;

export const WorktreeReleaseResponseSchema = z.strictObject({ session: SessionSchema });
export type WorktreeReleaseResponse = z.infer<typeof WorktreeReleaseResponseSchema>;

export const WorktreeDiscardRequestSchema = z.strictObject({
	requestId: z.string().min(8).max(128),
	confirmPath: z.string().min(1).optional(),
	confirmDigest: z.string().min(1).optional(),
});
export type WorktreeDiscardRequest = z.infer<typeof WorktreeDiscardRequestSchema>;

export const WorktreeDiscardResponseSchema = z.strictObject({
	session: SessionSchema,
	recoveryRef: z.string().min(1),
});
export type WorktreeDiscardResponse = z.infer<typeof WorktreeDiscardResponseSchema>;

export const RunYourselfRequestSchema = z.strictObject({
	requestId: z.string().min(8).max(128),
	seq: z.number().int().min(1).max(999999999999999),
	commandSha256: z.string().regex(/^[0-9a-f]{64}$/),
	root: z.string().min(1),
});
export type RunYourselfRequest = z.infer<typeof RunYourselfRequestSchema>;

export const RunYourselfResponseSchema = z.strictObject({
	operationId: z.string().min(1),
	command: z.string(),
	root: z.string().min(1),
});
export type RunYourselfResponse = z.infer<typeof RunYourselfResponseSchema>;

export const RunYourselfResultRequestSchema = z.strictObject({
	exitCode: z.number().int(),
});
export type RunYourselfResultRequest = z.infer<typeof RunYourselfResultRequestSchema>;

export const RunYourselfResultResponseSchema = z.strictObject({
	outcome: z.enum(["completed", "failed"]),
});
export type RunYourselfResultResponse = z.infer<typeof RunYourselfResultResponseSchema>;

export const SessionRootResponseSchema = z.strictObject({
	root: z.strictObject({
		kind: z.enum(["worktree", "project", "cwd"]),
		path: z.string(),
		label: z.string(),
	}),
});
export type SessionRootResponse = z.infer<typeof SessionRootResponseSchema>;

export const TurnStatusSchema = z.enum([
	"queued",
	"running",
	"recovering",
	"confirmed",
	"interrupted",
	"refused",
]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const TurnErrorReasonSchema = z.enum([
	"executor_lost",
	"provider_failed",
	"provider_not_configured",
	"provider_auth_expired",
	"aborted",
	"daemon_restart",
	"session_closed",
	"approval_delivery_failed",
	"worktree_lost",
]);
export type TurnErrorReason = z.infer<typeof TurnErrorReasonSchema>;

export const TurnSchema = z.strictObject({
	id: z.string(),
	sessionId: z.string(),
	status: TurnStatusSchema,
	modelRef: z.string(),
	thinkingLevel: ThinkingLevelSchema,
	providerCalls: z.number().int().min(0).max(1),
	errorReason: TurnErrorReasonSchema.nullable(),
	usage: z.unknown().nullable(),
	rev: z.number().int().nonnegative(),
	createdAt: z.string(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
});
export type Turn = z.infer<typeof TurnSchema>;

export const EntryRoleSchema = z.enum(["user", "assistant", "tool", "system"]);
export type EntryRole = z.infer<typeof EntryRoleSchema>;

export const EntryKindSchema = z.enum([
	"message",
	"tool_call",
	"tool_result",
	"diff_card",
	"run_yourself",
	"follow_up",
	"interrupt",
	"notice",
]);
export type EntryKind = z.infer<typeof EntryKindSchema>;

export const RESERVED_ENTRY_KINDS: readonly EntryKind[] = [
	"diff_card",
	"run_yourself",
	"follow_up",
];

export const MessagePayloadSchema = z.strictObject({ text: z.string() });
export const ToolCallPayloadSchema = z.strictObject({
	callId: z.string(),
	tool: z.string(),
	argsPreview: z.string(),
});
export const ToolResultPayloadSchema = z.strictObject({
	callId: z.string(),
	isError: z.boolean(),
	outputPreview: z.string(),
	truncated: z.boolean(),
});
export const InterruptPayloadSchema = z.strictObject({
	text: z.string(),
	partial: z.literal(true),
});
export const NoticePayloadSchema = z.strictObject({
	code: z.string(),
	text: z.string(),
	reason: z.string().optional(),
	sessionId: z.string().optional(),
	requestId: z.string().optional(),
	fromSessionId: z.string().optional(),
	summary: z.string().optional(),
});
export const DiffCardPayloadSchema = z.strictObject({
	title: z.string(),
	diff: z.string(),
	truncated: z.boolean().optional(),
});
export const RunYourselfPayloadSchema = z.strictObject({
	command: z.string(),
	explanation: z.string().optional(),
});
export const FollowUpPayloadSchema = z.strictObject({ text: z.string() });
export type EntryPayload = z.infer<
	| typeof MessagePayloadSchema
	| typeof ToolCallPayloadSchema
	| typeof ToolResultPayloadSchema
	| typeof InterruptPayloadSchema
	| typeof NoticePayloadSchema
	| typeof DiffCardPayloadSchema
	| typeof RunYourselfPayloadSchema
	| typeof FollowUpPayloadSchema
>;

export const EntryPayloadSchemaByKind: Readonly<Record<EntryKind, z.ZodType>> = {
	message: MessagePayloadSchema,
	tool_call: ToolCallPayloadSchema,
	tool_result: ToolResultPayloadSchema,
	diff_card: DiffCardPayloadSchema,
	run_yourself: RunYourselfPayloadSchema,
	follow_up: FollowUpPayloadSchema,
	interrupt: InterruptPayloadSchema,
	notice: NoticePayloadSchema,
};

export const EntrySchema = z.strictObject({
	seq: z.number().int().min(1).max(999999999999999),
	turnId: z.string().nullable(),
	role: EntryRoleSchema,
	kind: EntryKindSchema,
	partial: z.boolean(),
	payload: z.union([
		MessagePayloadSchema,
		ToolCallPayloadSchema,
		ToolResultPayloadSchema,
		InterruptPayloadSchema,
		NoticePayloadSchema,
		DiffCardPayloadSchema,
		RunYourselfPayloadSchema,
		FollowUpPayloadSchema,
	]),
	createdAt: z.string(),
});
export type Entry = z.infer<typeof EntrySchema>;

export const MessageModeSchema = z.enum(["send", "steer"]);
export type MessageMode = z.infer<typeof MessageModeSchema>;

export const SendMessageRequestSchema = z
	.strictObject({
		requestId: z.string().min(8).max(128),
		content: z.string().min(1).max(60000),
		mode: MessageModeSchema.optional(),
		turnId: z.string().min(1).optional(),
	})
	.superRefine((value, context) => {
		const mode = value.mode ?? "send";
		if (mode === "steer" && value.turnId === undefined) {
			context.addIssue({
				code: "custom",
				path: ["turnId"],
				message: "turnId is required with steer.",
			});
		}
		if (mode !== "steer" && value.turnId !== undefined) {
			context.addIssue({
				code: "custom",
				path: ["turnId"],
				message: "turnId is only accepted with steer.",
			});
		}
	});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const MessageReceiptSchema = z.strictObject({
	requestId: z.string(),
	execKey: z.string(),
	turnId: z.string(),
	seq: z.number().int().positive(),
	acceptedStatus: z.enum(["running", "queued", "refused"]),
	currentStatus: TurnStatusSchema,
	error: z
		.strictObject({
			code: z.string(),
			detail: z.string(),
		})
		.nullable(),
});
export type MessageReceipt = z.infer<typeof MessageReceiptSchema>;

export const AbortRequestSchema = z.strictObject({}).optional();
export const AbortResponseSchema = z.strictObject({ aborted: z.literal(true) });
export const CloseResponseSchema = z.strictObject({ session: SessionSchema });
export const ForkRequestSchema = z
	.strictObject({ atSeq: z.number().int().min(0).optional() })
	.optional();
export type ForkRequest = z.infer<typeof ForkRequestSchema>;

export const ToolStatusSchema = z.enum([
	"awaiting_approval",
	"running",
	"completed",
	"failed",
	"denied",
	"expired",
	"conflict",
]);
export type ToolStatus = z.infer<typeof ToolStatusSchema>;

export const SessionStreamErrorCodeSchema = z.enum([
	"executor_lost",
	"provider_failed",
	"provider_not_configured",
	"provider_auth_expired",
	"stream_overflow",
]);
export type SessionStreamErrorCode = z.infer<typeof SessionStreamErrorCodeSchema>;

export const SessionResyncSchema = z.strictObject({
	headSeq: z.number().int().nonnegative(),
	rev: z.number().int().nonnegative(),
	session: SessionSchema,
	turns: z.array(TurnSchema),
	toolStates: z.array(
		z.strictObject({
			turnId: z.string(),
			callId: z.string(),
			name: z.string(),
			status: ToolStatusSchema,
			approvalId: z.string().nullable(),
			rev: z.number().int().nonnegative(),
		}),
	),
	fragment: z
		.strictObject({
			turnId: z.string(),
			text: z.string(),
			rev: z.number().int().nonnegative(),
		})
		.nullable(),
	entries: z.array(EntrySchema),
});
export type SessionResync = z.infer<typeof SessionResyncSchema>;

export const ApprovalKindSchema = z.enum([
	"tool_permission",
	"factory_gate",
	"merge_authorization",
]);
export type ApprovalKind = z.infer<typeof ApprovalKindSchema>;

export const ApprovalSourceTypeSchema = z.enum(["session", "factory_run"]);
export type ApprovalSourceType = z.infer<typeof ApprovalSourceTypeSchema>;

export const ApprovalStatusSchema = z.enum([
	"pending",
	"approved",
	"denied",
	"replied",
	"expired",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalResolutionActionSchema = z.enum(["approve", "deny", "reply"]);
export type ApprovalResolutionAction = z.infer<typeof ApprovalResolutionActionSchema>;

export const ApprovalRootSchema = z.strictObject({
	kind: z.enum(["worktree", "project", "cwd"]),
	path: z.string(),
});
export type ApprovalRoot = z.infer<typeof ApprovalRootSchema>;

export const ApprovalSchema = z.strictObject({
	id: z.string(),
	kind: ApprovalKindSchema,
	sourceType: ApprovalSourceTypeSchema,
	sourceId: z.string(),
	sourceTurnId: z.string().nullable(),
	title: z.string(),
	prompt: z.string(),
	options: z.array(z.unknown()).nullable(),
	preview: z.string(),
	inspectable: z.boolean(),
	isolation: z.string(),
	status: ApprovalStatusSchema,
	resolutionAction: ApprovalResolutionActionSchema.nullable(),
	resolutionNote: z.string().nullable(),
	resolvedAt: z.string().nullable(),
	createdAt: z.string(),
	rev: z.number().int().nonnegative(),
	allowedScopes: z.array(GrantScopeSchema),
	root: ApprovalRootSchema,
	digest: z.string(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ApprovalListResponseSchema = z.strictObject({
	approvals: z.array(ApprovalSchema),
	pendingCount: z.number().int().nonnegative(),
	rev: z.number().int().nonnegative(),
});
export type ApprovalListResponse = z.infer<typeof ApprovalListResponseSchema>;

export const ResolveApprovalRequestSchema = z
	.strictObject({
		action: ApprovalResolutionActionSchema,
		optionId: z.string().min(1).optional(),
		note: z.string().min(1).max(2000).optional(),
		grantScope: GrantScopeSchema.optional(),
		digest: z.string().min(1),
	})
	.superRefine((value, context) => {
		if (value.grantScope !== undefined && value.action !== "approve") {
			context.addIssue({
				code: "custom",
				path: ["grantScope"],
				message: "grantScope is only accepted with approve.",
			});
		}
	});
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequestSchema>;

export const ResolveApprovalResponseSchema = z.strictObject({ approval: ApprovalSchema });

export const ApprovalSnapshotSchema = z.strictObject({
	approvals: z.array(ApprovalSchema),
	pendingCount: z.number().int().nonnegative(),
	rev: z.number().int().nonnegative(),
});
export type ApprovalSnapshot = z.infer<typeof ApprovalSnapshotSchema>;
