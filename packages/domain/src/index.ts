export {
	KEYBIND_CATALOG,
	KEYBIND_SCOPES,
	SYMBOL_KEYS,
	keybindsDoctor,
	parseChord,
	resolveKeymap,
	validateKeybindings,
	type KeybindFinding,
	type KeybindFindingKind,
	type KeybindMap,
	type KeybindScope,
	type KeybindingsValidation,
} from "./keymap";
export { chordFromKeyEvent, chordDispatchKey, type KeyEventLike } from "./key-chord";
export { resolveBackground } from "./background";
export {
	createDisplaySanitizer,
	sanitizeDisplay,
	type DisplaySanitizer,
} from "./sanitize";
export {
	CENTER_MIN,
	CENTER_MIN_SPLIT,
	LEFT_WIDTH_MAX,
	LEFT_WIDTH_MIN,
	RIGHT_WIDTH_MAX,
	RIGHT_WIDTH_MIN,
	layoutFor,
	type Breakpoint,
	type ComputedLayout,
	type ComputedLeftMode,
	type LayoutInput,
	type SidebarMode,
} from "./layout";
export type DomainPackage = "@aurora/domain";
