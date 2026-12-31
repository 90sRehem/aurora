import { KEYBIND_CATALOG, KEYBIND_SCOPES } from "@aurora/domain";

export const OMARCHY_AURORA_TEMPLATE = `{
  "name": "omarchy",
  "mode": "{{ mode }}",
  "palette": {
    "bg": "{{ background }}",
    "bgAlt": "{{ mix background foreground 4% }}",
    "surface": "{{ mix background foreground 6% }}",
    "surfaceAlt": "{{ mix background foreground 10% }}",
    "border": "{{ mix background foreground 30% }}",
    "borderMuted": "{{ mix background foreground 20% }}",
    "fg": "{{ foreground }}",
    "fgMuted": "{{ mix foreground background 34% }}",
    "fgDim": "{{ mix foreground background 52% }}",
    "accent": "{{ accent }}",
    "selectionBg": "{{ selection_background }}",
    "selectionFg": "{{ selection_foreground }}",
    "success": "{{ green }}",
    "warning": "{{ yellow }}",
    "error": "{{ red }}",
    "info": "{{ cyan }}",
    "diffAdded": "{{ green }}",
    "diffRemoved": "{{ red }}"
  }
}
`;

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
		"# [workspace]",
		'# projects_root = "~/Projects"',
		"",
		"# [ui]",
		'# leader_ui = "both" # both, hints or which-key',
		"# terminal_timeout_seconds = 600",
		"",
		"# [sessions]",
		"# silent_after_seconds = 120",
		"",
		"# [worktrees]",
		"# disposable_ignored = [\"node_modules\", \".turbo\", \".next\", \".nuxt\", \".svelte-kit\", \".parcel-cache\", \".vite\", \"__pycache__\", \".pytest_cache\", \".mypy_cache\", \".ruff_cache\"]",
		'# disposable_policy = "clean" # clean or keep',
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
