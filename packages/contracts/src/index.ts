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

export const ConfigViewSchema = z.strictObject({
	revision: z.number().int(),
	theme: ThemeViewSchema,
	background: BackgroundViewSchema,
	keymap: z.record(z.string(), z.record(z.string(), z.array(z.string()))),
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
});
export type ConfigFile = z.infer<typeof ConfigFileSchema>;

export type ContractsPackage = "@aurora/contracts";
