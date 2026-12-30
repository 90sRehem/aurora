import { KEYBIND_CATALOG, KEYBIND_SCOPES } from "@aurora/domain";

export function configInitTemplate(): string {
	const lines: string[] = [
		"# Aurora configuration",
		"# Every key is shown commented at its default value.",
		"",
		"# theme: one of omarchy, catppuccin-mocha, catppuccin-latte, kanagawa-wave",
		"# Omitted by default, which follows Omarchy when its aurora.json is present.",
		'# theme = "omarchy"',
		"",
		"# [appearance]",
		'# background = "theme" # one of off, theme, #RRGGBB',
		"",
		"# [appearance.sidebar.left]",
		'# background = "" # empty follows the global background',
		"# visible = true",
		"# width = 30",
		"",
		"# [appearance.sidebar.right]",
		'# background = ""',
		"# visible = true",
		"# width = 30",
		"",
		"# [appearance.center]",
		'# background = ""',
		"",
		"# [appearance.status_bar]",
		'# background = ""',
		"",
	];
	for (const scope of KEYBIND_SCOPES) {
		lines.push(`# [keybindings.${scope}]`);
		for (const [action, chords] of Object.entries(KEYBIND_CATALOG[scope])) {
			const value = chords.map((chord) => JSON.stringify(chord)).join(", ");
			lines.push(`# ${action} = [${value}]`);
		}
		lines.push("");
	}
	return `${lines.join("\n")}`;
}
