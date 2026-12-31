import { homedir } from "node:os";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { parse } from "smol-toml";
import {
	ConfigFileSchema,
	DEFAULT_DISPOSABLE_IGNORED,
	DEFAULT_DISPOSABLE_POLICY,
	DEFAULT_LEADER_UI,
	DEFAULT_PROJECTS_ROOT,
	DEFAULT_SILENT_AFTER_SECONDS,
	DEFAULT_TERMINAL_TIMEOUT_SECONDS,
	type BackgroundSurfaces,
	type ConfigError,
	type LeaderUi,
	type ThemeName,
} from "@aurora/contracts";
import { validateKeybindings } from "@aurora/domain";
import { sanitizeMessage } from "../../shared/errors";

export const CONFIG_FILE_MAX_BYTES = 262144;

export type ParsedConfigData = {
	readonly theme: ThemeName | undefined;
	readonly background: string;
	readonly rawBackground: string | null;
	readonly surfaces: BackgroundSurfaces;
	readonly keybindingOverrides: Record<string, Record<string, string[]>>;
	readonly projectsRoot: string;
	readonly leaderUi: LeaderUi;
	readonly terminalTimeoutSeconds: number;
	readonly silentAfterSeconds: number;
	readonly disposableIgnored: readonly string[];
	readonly disposablePolicy: "clean" | "keep";
};

export type ParsedConfigFile = {
	readonly config: ParsedConfigData;
	readonly error: ConfigError | null;
};

export type ConfigParseOptions = {
	readonly homeDir?: string;
	readonly profileDir?: string;
};

export function defaultSurfaceConfig(): BackgroundSurfaces {
	return {
		sidebar: {
			left: { background: "", visible: true, width: 26 },
			right: { background: "", visible: true, width: 42 },
		},
		center: { background: "" },
		status_bar: { background: "" },
	};
}

export function defaultParsedConfig(): ParsedConfigData {
	return {
		theme: undefined,
		background: "theme",
		rawBackground: null,
		surfaces: defaultSurfaceConfig(),
		keybindingOverrides: {},
		projectsRoot: DEFAULT_PROJECTS_ROOT,
		leaderUi: DEFAULT_LEADER_UI,
		terminalTimeoutSeconds: DEFAULT_TERMINAL_TIMEOUT_SECONDS,
		silentAfterSeconds: DEFAULT_SILENT_AFTER_SECONDS,
		disposableIgnored: [...DEFAULT_DISPOSABLE_IGNORED],
		disposablePolicy: DEFAULT_DISPOSABLE_POLICY,
	};
}

export function normalizeBackgroundSetting(value: string): string {
	return value === "off" || value === "theme" ? value : value.toLowerCase();
}

function normalizeSurfaceBackground(value: string): string {
	return value === "" || value === "off" || value === "theme" ? value : value.toLowerCase();
}

function dottedKey(path: readonly PropertyKey[], keys?: readonly string[]): string {
	const parts = path.map((part) => String(part));
	if (keys !== undefined && keys.length > 0) {
		const first = keys[0];
		if (first !== undefined) {
			parts.push(first);
		}
	}
	return parts.join(".");
}

function safeValidationMessage(code: string, key: string): string {
	if (code === "unrecognized_keys") {
		return key === "" ? "Unknown configuration key." : "Unknown configuration table or key.";
	}
	if (code === "invalid_type") {
		return key === "" ? "Invalid configuration value." : `Invalid type for ${key}.`;
	}
	if (code === "too_small" || code === "too_big") {
		return key === "" ? "Configuration value out of range." : `Value out of range for ${key}.`;
	}
	if (code === "invalid_value" || code === "invalid_enum_value") {
		return key === "" ? "Invalid configuration value." : `Invalid value for ${key}.`;
	}
	return key === "" ? "Invalid configuration value." : `Invalid value for ${key}.`;
}

function failure(key: string, message: string): ParsedConfigFile {
	return {
		config: defaultParsedConfig(),
		error: { code: "config_invalid", key, message: sanitizeMessage(message) },
	};
}

function realPathOrResolved(path: string): string {
	if (!existsSync(path)) {
		return resolve(path);
	}
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isSameOrAncestor(ancestor: string, candidate: string): boolean {
	return (
		ancestor === candidate ||
		ancestor === "/" ||
		candidate.startsWith(`${ancestor}${sep}`)
	);
}

export function expandProjectsRoot(raw: string, home: string): string {
	if (raw === "~") {
		return resolve(home);
	}
	if (raw.startsWith("~/")) {
		return resolve(home, raw.slice(2));
	}
	return resolve(raw);
}

export function validateProjectsRoot(
	raw: string,
	options: ConfigParseOptions = {},
): string | null {
	const home = resolve(options.homeDir ?? process.env.HOME ?? homedir());
	if (raw === "" || !(raw === "~" || raw.startsWith("~/") || isAbsolute(raw))) {
		return "Invalid projects_root path.";
	}
	const resolved = expandProjectsRoot(raw, home);
	const real = realPathOrResolved(resolved);
	const homeReal = realPathOrResolved(home);
	const profileDir = options.profileDir;
	const profileReal = profileDir === undefined ? null : realPathOrResolved(resolve(profileDir));
	if (real === "/" || real === homeReal || isSameOrAncestor(real, homeReal)) {
		return "projects_root cannot be /, $HOME or an ancestor of $HOME.";
	}
	if (
		profileReal !== null &&
		(isSameOrAncestor(real, profileReal) || isSameOrAncestor(profileReal, real))
	) {
		return "projects_root cannot equal or contain the Aurora profile directory.";
	}
	for (const sensitiveName of [".ssh", ".aws", ".gnupg", ".pi"]) {
		const sensitive = join(homeReal, sensitiveName);
		if (isSameOrAncestor(real, sensitive)) {
			return "projects_root cannot contain a credential directory.";
		}
	}
	return null;
}

const FORBIDDEN_DISPOSABLE_NAMES: ReadonlySet<string> = new Set([
	"",
	".",
	"..",
	".git",
	".specs",
	".design",
	".agents",
	".claude",
	".pi",
	".ssh",
	".aws",
	".gnupg",
]);

export function validateDisposableIgnored(entries: readonly string[]): string | null {
	for (const entry of entries) {
		if (entry.trim() !== entry) {
			return "disposable_ignored entries must not have surrounding whitespace.";
		}
		if (
			entry.includes("/") ||
			entry.includes("\\") ||
			/[*?[\]{}]/.test(entry) ||
			FORBIDDEN_DISPOSABLE_NAMES.has(entry) ||
			entry.startsWith(".env")
		) {
			return "disposable_ignored holds single exact directory names only.";
		}
	}
	return null;
}

function parseErrorResult(text: string, options: ConfigParseOptions): ParsedConfigFile {
	let parsed: unknown;
	try {
		parsed = parse(text);
	} catch (error) {
		const record = error as { message?: unknown; line?: unknown; column?: unknown };
		const rawMessage = typeof record.message === "string" ? record.message : "Invalid TOML.";
		const firstLine = rawMessage.split("\n")[0] ?? "Invalid TOML.";
		const configError: ConfigError = {
			code: "config_invalid",
			message: sanitizeMessage(firstLine),
		};
		if (typeof record.line === "number") {
			configError.line = record.line;
		}
		if (typeof record.column === "number") {
			configError.column = record.column;
		}
		return { config: defaultParsedConfig(), error: configError };
	}
	return validateParsedToml(parsed, options);
}

function validateParsedToml(parsed: unknown, options: ConfigParseOptions): ParsedConfigFile {
	const result = ConfigFileSchema.safeParse(parsed);
	if (!result.success) {
		const issue = result.error.issues[0];
		if (issue === undefined) {
			return {
				config: defaultParsedConfig(),
				error: { code: "config_invalid", message: "Invalid configuration value." },
			};
		}
		const keys = (issue as { keys?: readonly string[] }).keys;
		const key = sanitizeMessage(dottedKey(issue.path, keys));
		return {
			config: defaultParsedConfig(),
			error: {
				code: "config_invalid",
				key,
				message: safeValidationMessage(issue.code, key),
			},
		};
	}

	const data = result.data;
	const keybindings = validateKeybindings(data.keybindings);
	if (!keybindings.ok) {
		return failure(sanitizeMessage(keybindings.key), keybindings.message);
	}

	const projectsRoot = data.workspace?.projects_root ?? DEFAULT_PROJECTS_ROOT;
	const projectsRootError = validateProjectsRoot(projectsRoot, options);
	if (projectsRootError !== null) {
		return failure("workspace.projects_root", projectsRootError);
	}

	const rawLeaderUi = data.ui?.leader_ui ?? DEFAULT_LEADER_UI;
	if (rawLeaderUi !== "both" && rawLeaderUi !== "hints" && rawLeaderUi !== "which-key") {
		return failure("ui.leader_ui", "leader_ui must be both, hints or which-key.");
	}
	const rawTerminalTimeout =
		data.ui?.terminal_timeout_seconds ?? DEFAULT_TERMINAL_TIMEOUT_SECONDS;
	if (
		typeof rawTerminalTimeout !== "number" ||
		!Number.isInteger(rawTerminalTimeout) ||
		rawTerminalTimeout < 30 ||
		rawTerminalTimeout > 86400
	) {
		return failure(
			"ui.terminal_timeout_seconds",
			"terminal_timeout_seconds must be an integer between 30 and 86400.",
		);
	}
	const rawSilentAfter = data.sessions?.silent_after_seconds ?? DEFAULT_SILENT_AFTER_SECONDS;
	if (
		typeof rawSilentAfter !== "number" ||
		!Number.isInteger(rawSilentAfter) ||
		rawSilentAfter < 30 ||
		rawSilentAfter > 3600
	) {
		return failure(
			"sessions.silent_after_seconds",
			"silent_after_seconds must be an integer between 30 and 3600.",
		);
	}
	const rawDisposableIgnored =
		data.worktrees?.disposable_ignored === undefined
			? [...DEFAULT_DISPOSABLE_IGNORED]
			: data.worktrees.disposable_ignored;
	const disposableError = validateDisposableIgnored(rawDisposableIgnored);
	if (disposableError !== null) {
		return failure("worktrees.disposable_ignored", disposableError);
	}
	const rawDisposablePolicy = data.worktrees?.disposable_policy ?? DEFAULT_DISPOSABLE_POLICY;
	if (rawDisposablePolicy !== "clean" && rawDisposablePolicy !== "keep") {
		return failure(
			"worktrees.disposable_policy",
			"disposable_policy must be clean or keep.",
		);
	}

	const surfaces = defaultSurfaceConfig();
	const sidebar = data.appearance?.sidebar;
	const left = sidebar?.left;
	const right = sidebar?.right;
	surfaces.sidebar.left = {
		background: normalizeSurfaceBackground(left?.background ?? ""),
		visible: left?.visible ?? true,
		width: left?.width ?? 26,
	};
	surfaces.sidebar.right = {
		background: normalizeSurfaceBackground(right?.background ?? ""),
		visible: right?.visible ?? true,
		width: right?.width ?? 42,
	};
	surfaces.center = {
		background: normalizeSurfaceBackground(data.appearance?.center?.background ?? ""),
	};
	surfaces.status_bar = {
		background: normalizeSurfaceBackground(data.appearance?.status_bar?.background ?? ""),
	};

	const rawBackgroundValue = data.appearance?.background;
	const rawBackground =
		rawBackgroundValue === undefined ? null : normalizeBackgroundSetting(rawBackgroundValue);
	return {
		config: {
			theme: data.theme,
			background: normalizeBackgroundSetting(rawBackgroundValue ?? "theme"),
			rawBackground,
			surfaces,
			keybindingOverrides: keybindings.value,
			projectsRoot,
			leaderUi: rawLeaderUi,
			terminalTimeoutSeconds: rawTerminalTimeout,
			silentAfterSeconds: rawSilentAfter,
			disposableIgnored: [...rawDisposableIgnored],
			disposablePolicy: rawDisposablePolicy,
		},
		error: null,
	};
}

export function parseConfigText(text: string, options: ConfigParseOptions = {}): ParsedConfigFile {
	return parseErrorResult(text, options);
}

export function invalidConfigFile(
	reason: "not_regular_file" | "too_large" | "unreadable",
): ParsedConfigFile {
	const message =
		reason === "not_regular_file"
			? "Configuration file is not a regular file (not_regular_file)."
			: reason === "too_large"
				? "Configuration file is too large (too_large)."
				: "Configuration file could not be read.";
	return {
		config: defaultParsedConfig(),
		error: { code: "config_invalid", message },
	};
}
