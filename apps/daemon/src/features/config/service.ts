import { join } from "node:path";
import type {
	ConfigError,
	ConfigErrorCode,
	ConfigView,
	ThemeManifest,
	ThemePalette,
	ThemeSource,
	ThemeView,
} from "@aurora/contracts";
import type { AuroraPaths } from "@aurora/runner";
import { resolveBackground, resolveKeymap } from "@aurora/domain";
import { sanitizeMessage } from "../../shared/errors";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import {
	CONFIG_FILE_MAX_BYTES,
	defaultParsedConfig,
	invalidConfigFile,
	parseConfigText,
	type ParsedConfigFile,
} from "./config-file";
import { readOmarchyManifest } from "./omarchy";
import { isPresetTheme, themePresets } from "./presets";
import { readBoundedRegularFile } from "./read-safe";

const ERROR_PRIORITY: Readonly<Record<ConfigErrorCode, number>> = {
	config_invalid: 0,
	omarchy_theme_invalid: 1,
	omarchy_template_missing: 2,
	omarchy_theme_unavailable: 3,
};

function sortErrors(errors: readonly ConfigError[]): ConfigError[] {
	return errors.toSorted(
		(left, right) => ERROR_PRIORITY[left.code] - ERROR_PRIORITY[right.code],
	);
}

function themeError(code: ConfigErrorCode, message: string): ConfigError {
	return { code, message: sanitizeMessage(message) };
}

export type ConfigServiceOptions = {
	readonly paths: AuroraPaths;
	readonly now?: () => Date;
};

export type ConfigService = {
	loadInitial(): void;
	getSnapshot(): ConfigView;
	getConfig(): ConfigView;
	getTheme(): ThemeView;
	getRevision(): number;
};

export function createConfigService(options: ConfigServiceOptions): ConfigService {
	const { paths } = options;
	let revision = 0;
	let snapshot: ConfigView | null = null;
	let lastValidOmarchy: ThemeManifest | null = null;

	function publish(parsed: ParsedConfigFile): void {
		const config = parsed.config;
		const backgroundMode = config.background;
		const errors: ConfigError[] = [];
		if (parsed.error !== null) {
			errors.push(parsed.error);
		}

		let activeTheme: string;
		let source: ThemeSource;
		let manifest: ThemeManifest;
		let omarchyError: ConfigError | null = null;

		const themeSetting = config.theme;
		if (isPresetTheme(themeSetting)) {
			const preset = themePresets[themeSetting];
			activeTheme = preset.name;
			source = "preset";
			manifest = preset.manifest;
		} else {
			const explicit = themeSetting === "omarchy";
			const omarchyState = readOmarchyManifest(paths);
			if (omarchyState.kind === "valid") {
				lastValidOmarchy = omarchyState.manifest;
				activeTheme = "omarchy";
				source = "omarchy";
				manifest = omarchyState.manifest;
			} else if (lastValidOmarchy !== null) {
				activeTheme = "omarchy";
				source = "omarchy";
				manifest = lastValidOmarchy;
				if (explicit) {
					omarchyError =
						omarchyState.kind === "invalid"
							? themeError("omarchy_theme_invalid", omarchyState.message)
							: themeError(
									"omarchy_template_missing",
									"Omarchy has not rendered aurora.json yet.",
								);
				}
			} else {
				const fallback = themePresets["catppuccin-mocha"].manifest;
				manifest = fallback;
				activeTheme = "catppuccin-mocha";
				if (explicit) {
					source = "fallback";
					if (omarchyState.kind === "invalid") {
						omarchyError = themeError("omarchy_theme_invalid", omarchyState.message);
					} else if (omarchyState.kind === "missing_file") {
						omarchyError = themeError(
							"omarchy_template_missing",
							"Omarchy has not rendered aurora.json yet.",
						);
					} else {
						omarchyError = themeError(
							"omarchy_theme_unavailable",
							"Omarchy's current theme directory is unavailable.",
						);
					}
				} else {
					source = "preset";
				}
			}
		}

		if (omarchyError !== null) {
			errors.push(omarchyError);
		}
		const orderedErrors = sortErrors(errors);
		const palette: ThemePalette = manifest.palette;
		const theme: ThemeView = {
			activeTheme,
			source,
			mode: manifest.mode,
			palette,
			backgroundMode,
			error: orderedErrors[0] ?? null,
		};

		const keymap = resolveKeymap(config.keybindingOverrides) as Record<
			string,
			Record<string, string[]>
		>;

		revision += 1;
		snapshot = {
			revision,
			theme,
			background: {
				mode: backgroundMode,
				resolved: resolveBackground(backgroundMode, palette),
				surfaces: config.surfaces,
			},
			keymap,
			overrideActive: false,
			errors: orderedErrors,
		};
	}

	function loadInitial(): void {
		const configPath = join(paths.configDir, "config.toml");
		const read = readBoundedRegularFile(configPath, CONFIG_FILE_MAX_BYTES);
		let parsed: ParsedConfigFile;
		if (read.kind === "missing") {
			parsed = { config: defaultParsedConfig(), error: null };
		} else if (read.kind === "ok") {
			parsed = parseConfigText(read.text);
		} else if (read.kind === "not_regular_file") {
			parsed = invalidConfigFile("not_regular_file");
		} else if (read.kind === "too_large") {
			parsed = invalidConfigFile("too_large");
		} else {
			parsed = invalidConfigFile("unreadable");
		}
		publish(parsed);
	}

	function getSnapshot(): ConfigView {
		if (snapshot === null) {
			loadInitial();
		}
		if (snapshot === null) {
			throw new Error("config snapshot unavailable");
		}
		return snapshot;
	}

	return {
		loadInitial,
		getSnapshot,
		getConfig: getSnapshot,
		getTheme() {
			return getSnapshot().theme;
		},
		getRevision() {
			return revision;
		},
	};
}

export function getConfigRoute(service: ConfigService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/config",
		handler: () => jsonResponse(200, service.getConfig()),
	};
}

export function getThemeRoute(service: ConfigService): RouteDefinition {
	return {
		method: "GET",
		path: "/api/config/theme",
		handler: () => jsonResponse(200, service.getTheme()),
	};
}
