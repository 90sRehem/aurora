import type { ThemeManifest, ThemeName, ThemePalette } from "@aurora/contracts";

export type ThemePreset = {
	readonly name: Exclude<ThemeName, "omarchy">;
	readonly manifest: ThemeManifest;
	readonly sourceUrl: string;
	readonly commit: string;
};

// Palette values copied from the upstream repositories at the commits recorded here.
const catppuccinPaletteSource = {
	sourceUrl: "https://github.com/catppuccin/palette",
	commit: "07d02aa110ef9eb7e7427afca5c73ba9cf7f8ebd",
} as const;

const kanagawaPaletteSource = {
	sourceUrl: "https://github.com/rebelot/kanagawa.nvim",
	commit: "bb85e4bfc8d89b0e62c8fa53ccdd13d12e2f77b3",
} as const;

const mochaPalette: ThemePalette = {
	bg: "#1e1e2e",
	bgAlt: "#181825",
	surface: "#313244",
	surfaceAlt: "#45475a",
	border: "#6c7086",
	borderMuted: "#585b70",
	fg: "#cdd6f4",
	fgMuted: "#a6adc8",
	fgDim: "#7f849c",
	accent: "#89b4fa",
	selectionBg: "#45475a",
	selectionFg: "#cdd6f4",
	success: "#a6e3a1",
	warning: "#f9e2af",
	error: "#f38ba8",
	info: "#89dceb",
	diffAdded: "#a6e3a1",
	diffRemoved: "#f38ba8",
};

const lattePalette: ThemePalette = {
	bg: "#eff1f5",
	bgAlt: "#e6e9ef",
	surface: "#ccd0da",
	surfaceAlt: "#bcc0cc",
	border: "#9ca0b0",
	borderMuted: "#acb0be",
	fg: "#4c4f69",
	fgMuted: "#6c6f85",
	fgDim: "#8c8fa1",
	accent: "#1e66f5",
	selectionBg: "#bcc0cc",
	selectionFg: "#4c4f69",
	success: "#40a02b",
	warning: "#df8e1d",
	error: "#d20f39",
	info: "#04a5e5",
	diffAdded: "#40a02b",
	diffRemoved: "#d20f39",
};

const wavePalette: ThemePalette = {
	bg: "#1f1f28",
	bgAlt: "#181820",
	surface: "#2a2a37",
	surfaceAlt: "#363646",
	border: "#54546d",
	borderMuted: "#363646",
	fg: "#dcd7ba",
	fgMuted: "#c8c093",
	fgDim: "#727169",
	accent: "#7e9cd8",
	selectionBg: "#223249",
	selectionFg: "#dcd7ba",
	success: "#98bb6c",
	warning: "#e6c384",
	error: "#e82424",
	info: "#658594",
	diffAdded: "#76946a",
	diffRemoved: "#c34043",
};

export const themePresets: Readonly<
	Record<Exclude<ThemeName, "omarchy">, ThemePreset>
> = {
	"catppuccin-mocha": {
		name: "catppuccin-mocha",
		manifest: { name: "catppuccin-mocha", mode: "dark", palette: mochaPalette },
		...catppuccinPaletteSource,
	},
	"catppuccin-latte": {
		name: "catppuccin-latte",
		manifest: { name: "catppuccin-latte", mode: "light", palette: lattePalette },
		...catppuccinPaletteSource,
	},
	"kanagawa-wave": {
		name: "kanagawa-wave",
		manifest: { name: "kanagawa-wave", mode: "dark", palette: wavePalette },
		...kanagawaPaletteSource,
	},
};

export function isPresetTheme(
	name: ThemeName | undefined,
): name is Exclude<ThemeName, "omarchy"> {
	return name === "catppuccin-mocha" || name === "catppuccin-latte" || name === "kanagawa-wave";
}
