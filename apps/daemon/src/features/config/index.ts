export {
	CONFIG_FILE_MAX_BYTES,
	defaultParsedConfig,
	defaultSurfaceConfig,
	invalidConfigFile,
	normalizeBackgroundSetting,
	parseConfigText,
	type ParsedConfigData,
	type ParsedConfigFile,
} from "./config-file";
export {
	createConfigService,
	getConfigRoute,
	getThemeRoute,
	updateThemeRoute,
	type ConfigService,
	type ConfigServiceOptions,
	type CreateWatcher,
	type WatcherHandle,
	type WatcherHandlers,
} from "./service";
export { OMARCHY_MANIFEST_MAX_BYTES, readOmarchyManifest, type OmarchyReadState } from "./omarchy";
export { isPresetTheme, themePresets, type ThemePreset } from "./presets";
export { readBoundedRegularFile, type BoundedReadResult } from "./read-safe";
export { OMARCHY_AURORA_TEMPLATE, configInitTemplate } from "./template";
