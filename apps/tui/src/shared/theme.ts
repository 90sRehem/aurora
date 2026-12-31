import type { ConfigView, ThemePalette, ThemeView } from "@aurora/contracts";

export type SurfaceKey = "left" | "right" | "center" | "status_bar";

export function themeNameOf(theme: ThemeView & { name?: string }): string {
	return theme.name ?? theme.activeTheme;
}

export function paletteOf(config: ConfigView | null): ThemePalette | null {
	return config === null ? null : config.theme.palette;
}

export function surfaceBackground(config: ConfigView | null, surface: SurfaceKey): string | null {
	if (config === null) {
		return null;
	}
	const value =
		surface === "left"
			? config.background.surfaces.sidebar.left.background
			: surface === "right"
				? config.background.surfaces.sidebar.right.background
				: surface === "center"
					? config.background.surfaces.center.background
					: config.background.surfaces.status_bar.background;
	if (value === "off") {
		return null;
	}
	if (value === "theme") {
		return config.background.mode === "off" ? null : config.theme.palette.bg;
	}
	if (value === "") {
		return config.background.resolved;
	}
	return value;
}

export function panelBackground(config: ConfigView | null, surface: SurfaceKey): string | undefined {
	const value = surfaceBackground(config, surface);
	return value === null ? undefined : value;
}

export function focusedBorderColor(
	palette: ThemePalette | null,
	focused: boolean,
	mode: "NORMAL" | "INSERT" | "TERM",
): string | undefined {
	if (palette === null) {
		return undefined;
	}
	if (!focused) {
		return palette.borderMuted;
	}
	return mode === "NORMAL" ? palette.accent : palette.info;
}
