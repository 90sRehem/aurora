import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync, watch as fsWatch } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
	UpdateThemeRequestSchema,
	type ConfigError,
	type ConfigErrorCode,
	type ConfigView,
	type ThemeManifest,
	type ThemeName,
	type ThemePalette,
	type ThemeSource,
	type ThemeView,
	type UpdateThemeRequest,
} from "@aurora/contracts";
import { nearestExistingAncestor, type AuroraPaths } from "@aurora/runner";
import { resolveBackground, resolveKeymap } from "@aurora/domain";
import type { Authority } from "../../entities/authority";
import {
	createThemeOverrideRepository,
	type ThemeOverrideRecord,
} from "../../entities/theme-override";
import { AppError, sanitizeMessage } from "../../shared/errors";
import { jsonResponse, type RouteDefinition } from "../../shared/http";
import { unitOfWork, type Store } from "../../shared/store";
import {
	CONFIG_FILE_MAX_BYTES,
	defaultParsedConfig,
	invalidConfigFile,
	normalizeBackgroundSetting,
	parseConfigText,
	type ParsedConfigData,
	type ParsedConfigFile,
} from "./config-file";
import { readOmarchyManifest } from "./omarchy";
import { isPresetTheme, themePresets } from "./presets";
import { readBoundedRegularFile, type BoundedReadResult } from "./read-safe";

const ERROR_PRIORITY: Readonly<Record<ConfigErrorCode, number>> = {
	config_invalid: 0,
	omarchy_theme_invalid: 1,
	omarchy_template_missing: 2,
	omarchy_theme_unavailable: 3,
};

const DEBOUNCE_QUIET_MS = 75;
const DEBOUNCE_MAX_MS = 400;
const DOUBLE_READ_GAP_MS = 50;
const POLL_INTERVAL_MS = 2000;

function sortErrors(errors: readonly ConfigError[]): ConfigError[] {
	return errors.toSorted(
		(left, right) => ERROR_PRIORITY[left.code] - ERROR_PRIORITY[right.code],
	);
}

function themeError(code: ConfigErrorCode, message: string): ConfigError {
	return { code, message: sanitizeMessage(message) };
}

function sameConfigError(left: ConfigError | null, right: ConfigError | null): boolean {
	if (left === null || right === null) {
		return left === right;
	}
	return (
		left.code === right.code &&
		left.message === right.message &&
		left.key === right.key &&
		left.line === right.line &&
		left.column === right.column
	);
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameOutcome(left: BoundedReadResult, right: BoundedReadResult): boolean {
	if (left.kind !== right.kind) {
		return false;
	}
	if (left.kind === "ok" && right.kind === "ok") {
		return left.text === right.text;
	}
	return true;
}

export type WatcherHandlers = {
	readonly onChange: () => void;
	readonly onError: (error: unknown) => void;
};

export type WatcherHandle = {
	close(): void;
};

export type CreateWatcher = (dir: string, handlers: WatcherHandlers) => WatcherHandle;

function defaultCreateWatcher(dir: string, handlers: WatcherHandlers): WatcherHandle {
	const watcher = fsWatch(dir, { persistent: false }, () => handlers.onChange());
	watcher.on("error", (error) => handlers.onError(error));
	return {
		close() {
			watcher.close();
		},
	};
}

export type ConfigServiceOptions = {
	readonly paths: AuroraPaths;
	readonly now?: () => Date;
	readonly createWatcher?: CreateWatcher;
	readonly store?: Store;
	readonly authority?: Authority;
	readonly logger?: (line: string) => void;
};

export type ConfigService = {
	loadInitial(): void;
	startWatching(): void;
	stop(): void;
	getSnapshot(): ConfigView;
	getConfig(): ConfigView;
	getTheme(): ThemeView;
	getRevision(): number;
	updateTheme(input: UpdateThemeRequest): Promise<ThemeView>;
	onSnapshot(listener: (snapshot: ConfigView) => void): () => void;
	getSilentAfterSeconds(): number;
	getProjectsRoot(): string;
	getUiSettings(): { readonly leaderUi: string; readonly terminalTimeoutSeconds: number };
	getWorktreeSettings(): {
		readonly disposableIgnored: readonly string[];
		readonly disposablePolicy: "clean" | "keep";
	};
};

export function createConfigService(options: ConfigServiceOptions): ConfigService {
	const { paths } = options;
	const store = options.store;
	const authority = options.authority;
	const now = options.now ?? (() => new Date());
	const overrideRepository = createThemeOverrideRepository();
	const createWatcher = options.createWatcher ?? defaultCreateWatcher;
	const logger = options.logger ?? (() => undefined);
	const configPath = join(paths.configDir, "config.toml");

	let revision = 0;
	let generation = 0;
	let snapshot: ConfigView | null = null;
	let lastValidOmarchy: ThemeManifest | null = null;

	let appliedConfig: ParsedConfigData = defaultParsedConfig();
	let override: ThemeOverrideRecord | null = null;
	let configError: ConfigError | null = null;
	let lastAppliedHash: string | null = null;
	let lastObservedHash: string | null = null;
	let lastPresent = false;

	const snapshotListeners = new Set<(snapshot: ConfigView) => void>();
	const parseOptions = {
		homeDir: process.env.HOME ?? homedir(),
		profileDir: paths.profileDir,
	};

	let lastConfigSignature = "";
	let lastOmarchySignature = "";
	let omarchyDirty = false;
	let stopped = false;
	let queue: Promise<unknown> = Promise.resolve();
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let maxTimer: ReturnType<typeof setTimeout> | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let reloadRunning: Promise<void> | null = null;
	let pendingReload = false;

	const watched = new Map<string, { readonly ino: string; readonly watcher: WatcherHandle }>();

	function serialize<T>(task: () => T | Promise<T>): Promise<T> {
		const run = queue.then(task, task);
		queue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	}

	function configSignature(): string {
		try {
			const linkStat = lstatSync(configPath);
			let target: string | null = null;
			let targetStat = "broken";
			try {
				target = realpathSync(configPath);
				const stats = statSync(configPath);
				targetStat = `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
			} catch {
				// Broken symlink or unreadable target still changes the link identity.
			}
			return JSON.stringify({
				present: true,
				linkIno: String(linkStat.ino),
				linkMtime: linkStat.mtimeMs,
				target,
				targetStat,
			});
		} catch {
			return JSON.stringify({ present: false });
		}
	}

	function omarchySignature(): string {
		const currentDir = join(paths.omarchyStateDir, "current");
		const themeDir = join(currentDir, "theme");
		const manifestPath = join(themeDir, "aurora.json");
		try {
			const currentStats = statSync(currentDir);
			if (!currentStats.isDirectory()) {
				return JSON.stringify({ current: false });
			}
			let themePart = "missing";
			let manifestPart = "missing";
			try {
				const themeStats = statSync(themeDir);
				if (themeStats.isDirectory()) {
					themePart = String(themeStats.ino);
					try {
						const manifestStats = statSync(manifestPath);
						manifestPart = `${manifestStats.ino}:${manifestStats.size}:${manifestStats.mtimeMs}`;
					} catch {
						manifestPart = "missing";
					}
				}
			} catch {
				// The theme directory is absent.
			}
			return JSON.stringify({
				current: String(currentStats.ino),
				theme: themePart,
				manifest: manifestPart,
			});
		} catch {
			return JSON.stringify({ current: false });
		}
	}
	function readStoredOverride(): ThemeOverrideRecord | null {
		if (store === undefined) {
			return null;
		}
		return unitOfWork(store, (tx) => overrideRepository.get(tx));
	}

	function clearOverrideViaSystem(): void {
		if (authority !== undefined) {
			authority.run("config.override.clear", { origin: "system" }, (ctx, tx) => {
				overrideRepository.delete(ctx, tx);
			});
		}
		override = null;
	}

	function reconcileOverrideWithFile(
		rawTheme: ThemeName | null,
		rawBackground: string | null,
	): void {
		if (override === null) {
			return;
		}
		if (rawTheme === override.baseTheme && rawBackground === override.baseBackground) {
			return;
		}
		clearOverrideViaSystem();
	}

	function buildSnapshot(): ConfigView {
		const errors: ConfigError[] = [];
		if (configError !== null) {
			errors.push(configError);
		}

		const overrideActive = override !== null;
		let activeTheme: string;
		let source: ThemeSource;
		let manifest: ThemeManifest;
		let omarchyError: ConfigError | null = null;
		const themeSetting = override !== null ? override.theme : appliedConfig.theme;
		const effectiveBackground =
			override !== null ? override.backgroundMode : appliedConfig.background;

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
			name: manifest.name,
			source,
			mode: manifest.mode,
			palette,
			backgroundMode: effectiveBackground,
			error: orderedErrors[0] ?? null,
		};
		const keymap = resolveKeymap(appliedConfig.keybindingOverrides) as Record<
			string,
			Record<string, string[]>
		>;

		revision += 1;
		generation += 1;
		omarchyDirty = false;
		const view: ConfigView = {
			revision,
			theme,
			background: {
				mode: effectiveBackground,
				resolved: resolveBackground(effectiveBackground, palette),
				surfaces: appliedConfig.surfaces,
			},
			keymap,
			workspace: { projectsRoot: appliedConfig.projectsRoot },
			ui: {
				leaderUi: appliedConfig.leaderUi,
				terminalTimeoutSeconds: appliedConfig.terminalTimeoutSeconds,
			},
			overrideActive,
			errors: orderedErrors,
		};
		snapshot = view;
		for (const listener of Array.from(snapshotListeners)) {
			try {
				listener(view);
			} catch (error) {
				logger(
					`config_listener_failed: ${sanitizeMessage(error instanceof Error ? error.message : String(error))}`,
				);
			}
		}
		return view;
	}

	function repaintIfOmarchyDirty(): void {
		if (omarchyDirty) {
			buildSnapshot();
		}
	}

	function reportReloadFailure(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		logger(`config_reload_failed: ${sanitizeMessage(message)}`);
	}

	function processStableRead(read: BoundedReadResult): void {
		if (read.kind === "ok") {
			if (read.text.length === 0) {
				repaintIfOmarchyDirty();
				return;
			}
			const hash = hashText(read.text);
			const parsed: ParsedConfigFile = parseConfigText(read.text, parseOptions);
			if (parsed.error !== null) {
				if (
					lastPresent &&
					lastObservedHash === hash &&
					sameConfigError(configError, parsed.error)
				) {
					repaintIfOmarchyDirty();
					return;
				}
				configError = parsed.error;
				lastObservedHash = hash;
				lastPresent = true;
				buildSnapshot();
				return;
			}
			if (
				lastPresent &&
				lastAppliedHash === hash &&
				configError === null
			) {
				repaintIfOmarchyDirty();
				return;
			}
			reconcileOverrideWithFile(parsed.config.theme ?? null, parsed.config.rawBackground);
			appliedConfig = parsed.config;
			configError = null;
			lastAppliedHash = hash;
			lastObservedHash = hash;
			lastPresent = true;
			buildSnapshot();
			return;
		}
		if (read.kind === "missing") {
			if (!lastPresent && configError === null) {
				repaintIfOmarchyDirty();
				return;
			}
			reconcileOverrideWithFile(null, null);
			appliedConfig = defaultParsedConfig();
			configError = null;
			lastAppliedHash = null;
			lastObservedHash = null;
			lastPresent = false;
			buildSnapshot();
			return;
		}
		const reason =
			read.kind === "not_regular_file"
				? "not_regular_file"
				: read.kind === "too_large"
					? "too_large"
					: "unreadable";
		const error = invalidConfigFile(reason).error;
		const marker = `invalid-kind:${reason}`;
		if (lastPresent && lastObservedHash === marker && sameConfigError(configError, error)) {
			repaintIfOmarchyDirty();
			return;
		}
		if (error !== null) {
			configError = error;
		}
		lastObservedHash = marker;
		lastPresent = true;
		buildSnapshot();
	}

	async function runReloadSequence(): Promise<void> {
		for (;;) {
			if (stopped) {
				return;
			}
			const startedGeneration = generation;
			const first = readBoundedRegularFile(configPath, CONFIG_FILE_MAX_BYTES);
			await delay(DOUBLE_READ_GAP_MS);
			if (stopped) {
				return;
			}
			const second = readBoundedRegularFile(configPath, CONFIG_FILE_MAX_BYTES);
			if (!sameOutcome(first, second)) {
				scheduleReload();
				return;
			}
			let stale = false;
			await serialize(() => {
				if (stopped) {
					return;
				}
				if (generation !== startedGeneration) {
					stale = true;
					return;
				}
				processStableRead(first);
			});
			if (!stale) {
				return;
			}
		}
	}

	async function triggerReload(): Promise<void> {
		if (stopped) {
			return;
		}
		if (reloadRunning !== null) {
			pendingReload = true;
			return;
		}
		const runner = (async () => {
			for (;;) {
				pendingReload = false;
				try {
					await runReloadSequence();
				} catch (error) {
					reportReloadFailure(error);
					pendingReload = true;
					break;
				}
				if (!pendingReload || stopped) {
					break;
				}
			}
		})();
		reloadRunning = runner.finally(() => {
			reloadRunning = null;
		});
		await reloadRunning;
	}

	function clearDebounce(): void {
		if (debounceTimer !== null) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		if (maxTimer !== null) {
			clearTimeout(maxTimer);
			maxTimer = null;
		}
	}

	function fireDebouncedReload(): void {
		clearDebounce();
		void triggerReload().catch(reportReloadFailure);
	}

	function scheduleReload(): void {
		if (stopped) {
			return;
		}
		if (debounceTimer !== null) {
			clearTimeout(debounceTimer);
		}
		debounceTimer = setTimeout(fireDebouncedReload, DEBOUNCE_QUIET_MS);
		debounceTimer.unref?.();
		if (maxTimer === null) {
			maxTimer = setTimeout(fireDebouncedReload, DEBOUNCE_MAX_MS);
			maxTimer.unref?.();
		}
	}

	function desiredWatchDirs(): string[] {
		const dirs = new Set<string>();
		const configDir = paths.configDir;
		try {
			const stats = statSync(configDir);
			dirs.add(stats.isDirectory() ? configDir : nearestExistingAncestor(configDir));
		} catch {
			dirs.add(nearestExistingAncestor(configDir));
		}
		try {
			const realPath = realpathSync(configPath);
			dirs.add(dirname(realPath));
		} catch {
			// The config directory watch still covers a missing or broken target.
		}
		const currentDir = join(paths.omarchyStateDir, "current");
		try {
			const currentStats = statSync(currentDir);
			dirs.add(
				currentStats.isDirectory() ? currentDir : nearestExistingAncestor(currentDir),
			);
		} catch {
			dirs.add(nearestExistingAncestor(currentDir));
		}
		try {
			const themeStats = statSync(join(currentDir, "theme"));
			if (themeStats.isDirectory()) {
				dirs.add(join(currentDir, "theme"));
			}
		} catch {
			// The inner theme directory appears after the first Omarchy render.
		}
		return [...dirs];
	}

	function ensureWatches(): void {
		for (const [dir, entry] of Array.from(watched.entries())) {
			let currentIno: string | null = null;
			try {
				const stats = statSync(dir);
				if (stats.isDirectory()) {
					currentIno = String(stats.ino);
				}
			} catch {
				currentIno = null;
			}
			if (currentIno === null || currentIno !== entry.ino) {
				try {
					entry.watcher.close();
				} catch {
					// The watcher may already be closed after an error.
				}
				watched.delete(dir);
			}
		}
		for (const dir of desiredWatchDirs()) {
			if (watched.has(dir)) {
				continue;
			}
			let ino: string;
			try {
				const stats = statSync(dir);
				if (!stats.isDirectory()) {
					continue;
				}
				ino = String(stats.ino);
			} catch {
				continue;
			}
			let handle: WatcherHandle | null = null;
			const onError = (): void => {
				if (handle !== null) {
					try {
						handle.close();
					} catch {
						// Ignore a duplicate error event.
					}
					const current = watched.get(dir);
					if (current?.watcher === handle) {
						watched.delete(dir);
					}
				}
				reconcile();
			};
			try {
				handle = createWatcher(dir, {
					onChange: () => {
						reconcile();
					},
					onError,
				});
				watched.set(dir, { ino, watcher: handle });
			} catch {
				// A transient missing directory is retried by the poll.
			}
		}
	}

	function reconcileInternal(): void {
		ensureWatches();
		let changed = false;
		const omarchySig = omarchySignature();
		if (omarchySig !== lastOmarchySignature) {
			lastOmarchySignature = omarchySig;
			omarchyDirty = true;
			changed = true;
		}
		const configSig = configSignature();
		if (configSig !== lastConfigSignature) {
			lastConfigSignature = configSig;
			changed = true;
		}
		if (changed || pendingReload) {
			scheduleReload();
		}
	}

	function reconcile(): void {
		if (stopped) {
			return;
		}
		try {
			reconcileInternal();
		} catch (error) {
			reportReloadFailure(error);
			pendingReload = true;
		}
	}

	function loadInitial(): void {
		const preConfigSignature = configSignature();
		const preOmarchySignature = omarchySignature();
		override = readStoredOverride();
		let fileValidated = false;
		let rawTheme: ThemeName | null = null;
		let rawBackground: string | null = null;
		const read = readBoundedRegularFile(configPath, CONFIG_FILE_MAX_BYTES);
		if (read.kind === "missing") {
			appliedConfig = defaultParsedConfig();
			configError = null;
			lastAppliedHash = null;
			lastObservedHash = null;
			lastPresent = false;
			fileValidated = true;
		} else if (read.kind === "ok") {
			if (read.text.length === 0) {
				appliedConfig = defaultParsedConfig();
				configError = null;
				lastAppliedHash = null;
				lastObservedHash = null;
				lastPresent = false;
			} else {
				const parsed = parseConfigText(read.text, parseOptions);
				if (parsed.error !== null) {
					appliedConfig = defaultParsedConfig();
					configError = parsed.error;
					lastAppliedHash = null;
					lastObservedHash = hashText(read.text);
					lastPresent = true;
				} else {
					appliedConfig = parsed.config;
					configError = null;
					lastAppliedHash = hashText(read.text);
					lastObservedHash = lastAppliedHash;
					lastPresent = true;
					fileValidated = true;
					rawTheme = parsed.config.theme ?? null;
					rawBackground = parsed.config.rawBackground;
				}
			}
		} else {
			const reason =
				read.kind === "not_regular_file"
					? "not_regular_file"
					: read.kind === "too_large"
						? "too_large"
						: "unreadable";
			appliedConfig = defaultParsedConfig();
			configError = invalidConfigFile(reason).error;
			lastAppliedHash = null;
			lastObservedHash = `invalid-kind:${reason}`;
			lastPresent = true;
		}
		if (fileValidated) {
			reconcileOverrideWithFile(rawTheme, rawBackground);
		}
		lastConfigSignature = preConfigSignature;
		lastOmarchySignature = preOmarchySignature;
		omarchyDirty = false;
		buildSnapshot();
	}

	function startWatching(): void {
		if (stopped) {
			return;
		}
		ensureWatches();
		reconcile();
		if (pollTimer === null) {
			pollTimer = setInterval(() => {
				reconcile();
			}, POLL_INTERVAL_MS);
			pollTimer.unref?.();
		}
	}

	function stop(): void {
		stopped = true;
		clearDebounce();
		if (pollTimer !== null) {
			clearInterval(pollTimer);
			pollTimer = null;
		}
		for (const entry of watched.values()) {
			try {
				entry.watcher.close();
			} catch {
				// Ignore close errors during shutdown.
			}
		}
		watched.clear();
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

	async function updateTheme(input: UpdateThemeRequest): Promise<ThemeView> {
		if (store === undefined || authority === undefined) {
			throw new AppError("internal", "Theme overrides are unavailable.", 500);
		}
		const theme = input.theme;
		const backgroundMode = normalizeBackgroundSetting(input.backgroundMode);
		return await serialize(() => {
			const record: ThemeOverrideRecord = {
				theme,
				backgroundMode,
				baseTheme: appliedConfig.theme ?? null,
				baseBackground: appliedConfig.rawBackground,
				updatedAt: now().toISOString(),
			};
			authority.run("config.override.write", { origin: "operator" }, (ctx, tx) => {
				overrideRepository.upsert(ctx, tx, record);
			});
			override = record;
			return buildSnapshot().theme;
		});
	}

	return {
		loadInitial,
		startWatching,
		stop,
		getSnapshot,
		getConfig: getSnapshot,
		getTheme() {
			return getSnapshot().theme;
		},
		getRevision() {
			return revision;
		},
		updateTheme,
		onSnapshot(listener) {
			snapshotListeners.add(listener);
			return () => {
				snapshotListeners.delete(listener);
			};
		},
		getSilentAfterSeconds() {
			return appliedConfig.silentAfterSeconds;
		},
		getProjectsRoot() {
			return appliedConfig.projectsRoot;
		},
		getUiSettings() {
			return {
				leaderUi: appliedConfig.leaderUi,
				terminalTimeoutSeconds: appliedConfig.terminalTimeoutSeconds,
			};
		},
		getWorktreeSettings() {
			return {
				disposableIgnored: appliedConfig.disposableIgnored,
				disposablePolicy: appliedConfig.disposablePolicy,
			};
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

export function updateThemeRoute(service: ConfigService): RouteDefinition {
	return {
		method: "PUT",
		path: "/api/config/theme",
		bodySchema: UpdateThemeRequestSchema,
		handler: async ({ body }) => {
			const updated = await service.updateTheme(body as UpdateThemeRequest);
			return jsonResponse(200, {
				activeTheme: updated.activeTheme,
				palette: updated.palette,
			});
		},
	};
}
