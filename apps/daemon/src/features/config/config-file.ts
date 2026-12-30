import { parse } from "smol-toml";
import {
	ConfigFileSchema,
	type BackgroundSurfaces,
	type ConfigError,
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
};

export type ParsedConfigFile = {
	readonly config: ParsedConfigData;
	readonly error: ConfigError | null;
};

export function defaultSurfaceConfig(): BackgroundSurfaces {
	return {
		sidebar: {
			left: { background: "", visible: true, width: 30 },
			right: { background: "", visible: true, width: 30 },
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

function parseErrorResult(text: string): ParsedConfigFile {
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
	return validateParsedToml(parsed);
}

function validateParsedToml(parsed: unknown): ParsedConfigFile {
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
		return {
			config: defaultParsedConfig(),
			error: {
				code: "config_invalid",
				key: sanitizeMessage(keybindings.key),
				message: sanitizeMessage(keybindings.message),
			},
		};
	}

	const surfaces = defaultSurfaceConfig();
	const sidebar = data.appearance?.sidebar;
	const left = sidebar?.left;
	const right = sidebar?.right;
	surfaces.sidebar.left = {
		background: normalizeSurfaceBackground(left?.background ?? ""),
		visible: left?.visible ?? true,
		width: left?.width ?? 30,
	};
	surfaces.sidebar.right = {
		background: normalizeSurfaceBackground(right?.background ?? ""),
		visible: right?.visible ?? true,
		width: right?.width ?? 30,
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
		},
		error: null,
	};
}

export function parseConfigText(text: string): ParsedConfigFile {
	return parseErrorResult(text);
}

export function invalidConfigFile(reason: "not_regular_file" | "too_large" | "unreadable"): ParsedConfigFile {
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
