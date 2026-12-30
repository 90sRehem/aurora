export const KEYBIND_SCOPES = ["global", "approvals", "chat"] as const;

export type KeybindScope = (typeof KEYBIND_SCOPES)[number];

export const KEYBIND_CATALOG: Readonly<
	Record<KeybindScope, Readonly<Record<string, readonly string[]>>>
> = {
	global: {
		command_bar: ["ctrl+k"],
		which_key: ["space"],
		toggle_focus_mode: ["ctrl+f"],
		toggle_left_sidebar: ["ctrl+b"],
		toggle_right_sidebar: ["ctrl+n"],
		focus_approvals: ["ctrl+a"],
		quit: ["q"],
	},
	approvals: {
		approve: ["a"],
		deny: ["d"],
		reply: ["r"],
		open_source: ["enter"],
	},
	chat: {
		send: ["enter"],
		newline: ["shift+enter"],
	},
};

export type KeybindMap = Record<KeybindScope, Record<string, string[]>>;

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;
const MODIFIERS = new Set<string>(MODIFIER_ORDER);
const SYMBOL_KEYS = new Set(["`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/"]);
const NAMED_KEYS = new Set([
	"enter",
	"escape",
	"tab",
	"backspace",
	"delete",
	"insert",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	"space",
	"plus",
	"f1",
	"f2",
	"f3",
	"f4",
	"f5",
	"f6",
	"f7",
	"f8",
	"f9",
	"f10",
	"f11",
	"f12",
]);

export function parseChord(input: string): string | null {
	if (input === "" || /\s/.test(input)) {
		return null;
	}
	const parts = input.split("+");
	if (parts.some((part) => part === "")) {
		return null;
	}
	const keyRaw = parts[parts.length - 1];
	if (keyRaw === undefined) {
		return null;
	}
	const modifiers = new Set<string>();
	for (const rawModifier of parts.slice(0, -1)) {
		const modifier = rawModifier.toLowerCase();
		if (!MODIFIERS.has(modifier) || modifiers.has(modifier)) {
			return null;
		}
		modifiers.add(modifier);
	}

	let key: string;
	if (keyRaw.length === 1) {
		const character = keyRaw;
		if (/^[a-z]$/.test(character) || /^[0-9]$/.test(character)) {
			key = character;
		} else if (SYMBOL_KEYS.has(character)) {
			key = character;
		} else if (/^[A-Z]$/.test(character)) {
			key = character.toLowerCase();
			modifiers.add("shift");
		} else {
			return null;
		}
	} else {
		const named = keyRaw.toLowerCase();
		if (!NAMED_KEYS.has(named)) {
			return null;
		}
		key = named;
	}

	const orderedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
	return [...orderedModifiers, key].join("+");
}

export type KeybindingsValidation =
	| { readonly ok: true; readonly value: Record<string, Record<string, string[]>> }
	| { readonly ok: false; readonly key: string; readonly message: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateKeybindings(section: unknown): KeybindingsValidation {
	if (section === undefined) {
		return { ok: true, value: {} };
	}
	if (!isPlainObject(section)) {
		return { ok: false, key: "keybindings", message: "keybindings must be a table." };
	}
	const value: Record<string, Record<string, string[]>> = {};
	for (const [scope, scopeValue] of Object.entries(section)) {
		const scopeKey = `keybindings.${scope}`;
		if (!(KEYBIND_SCOPES as readonly string[]).includes(scope)) {
			return { ok: false, key: scopeKey, message: "Unknown keybinding scope." };
		}
		const typedScope = scope as KeybindScope;
		if (!isPlainObject(scopeValue)) {
			return { ok: false, key: scopeKey, message: "Keybinding scope must be a table." };
		}
		const actions: Record<string, string[]> = {};
		const catalogActions = KEYBIND_CATALOG[typedScope];
		for (const [action, chordsValue] of Object.entries(scopeValue)) {
			const actionKey = `${scopeKey}.${action}`;
			if (!Object.hasOwn(catalogActions, action)) {
				return {
					ok: false,
					key: actionKey,
					message: "Unknown keybinding action.",
				};
			}
			if (!Array.isArray(chordsValue)) {
				return {
					ok: false,
					key: actionKey,
					message: "Keybinding chords must be a list.",
				};
			}
			const canonical: string[] = [];
			for (const chord of chordsValue) {
				if (typeof chord !== "string") {
					return {
						ok: false,
						key: actionKey,
						message: "Each keybinding chord must be a string.",
					};
				}
				const parsed = parseChord(chord);
				if (parsed === null) {
					return {
						ok: false,
						key: actionKey,
						message: "Invalid key chord.",
					};
				}
				if (canonical.includes(parsed)) {
					return {
						ok: false,
						key: actionKey,
						message: "Duplicate key chord.",
					};
				}
				canonical.push(parsed);
			}
			actions[action] = canonical;
		}
		value[scope] = actions;
	}
	return { ok: true, value };
}

export function resolveKeymap(
	overrides: Record<string, Record<string, readonly string[]>> = {},
): KeybindMap {
	const result = {} as KeybindMap;
	for (const scope of KEYBIND_SCOPES) {
		const actions: Record<string, string[]> = {};
		const catalog = KEYBIND_CATALOG[scope];
		const scopeOverrides = overrides[scope] ?? {};
		for (const [action, defaults] of Object.entries(catalog)) {
			const source = Object.hasOwn(scopeOverrides, action)
				? (scopeOverrides[action] ?? [])
				: defaults;
			actions[action] = source.map((chord) => parseChord(chord) ?? chord);
		}
		result[scope] = actions;
	}
	return result;
}

export type KeybindFindingKind = "clash" | "shadowed_by_global";

export type KeybindFinding = {
	readonly scope: KeybindScope;
	readonly chord: string;
	readonly actions: readonly string[];
	readonly kind: KeybindFindingKind;
};

function scopeChords(keybindings: KeybindMap, scope: KeybindScope): Map<string, string[]> {
	const map = new Map<string, string[]>();
	for (const [action, chords] of Object.entries(keybindings[scope] ?? {})) {
		for (const chord of chords) {
			const canonical = parseChord(chord) ?? chord;
			const existing = map.get(canonical) ?? [];
			existing.push(action);
			map.set(canonical, existing);
		}
	}
	return map;
}

function findingKindOrder(kind: KeybindFindingKind): number {
	return kind === "clash" ? 0 : 1;
}

export function keybindsDoctor(keybindings: KeybindMap): readonly KeybindFinding[] {
	const findings: KeybindFinding[] = [];
	const globalChords = scopeChords(keybindings, "global");
	for (const scope of KEYBIND_SCOPES) {
		const chords = scope === "global" ? globalChords : scopeChords(keybindings, scope);
		for (const [chord, actions] of chords) {
			if (actions.length >= 2) {
				findings.push({
					scope,
					chord,
					actions: actions.toSorted(),
					kind: "clash",
				});
			}
			if (scope !== "global") {
				const globalActions = globalChords.get(chord);
				if (globalActions !== undefined && globalActions.length > 0) {
					findings.push({
						scope,
						chord,
						actions: [...globalActions.toSorted(), ...actions.toSorted()],
						kind: "shadowed_by_global",
					});
				}
			}
		}
	}
	const scopeOrder = new Map(KEYBIND_SCOPES.map((scope, index) => [scope, index]));
	return findings.toSorted((left, right) => {
		const scopeDiff =
			(scopeOrder.get(left.scope) ?? 0) - (scopeOrder.get(right.scope) ?? 0);
		if (scopeDiff !== 0) {
			return scopeDiff;
		}
		if (left.chord !== right.chord) {
			return left.chord < right.chord ? -1 : 1;
		}
		return findingKindOrder(left.kind) - findingKindOrder(right.kind);
	});
}
