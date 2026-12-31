import { parseChord, SYMBOL_KEYS } from "./keymap";

export type KeyEventLike = {
	readonly name: string;
	readonly ctrl?: boolean;
	readonly meta?: boolean;
	readonly option?: boolean;
	readonly shift?: boolean;
	readonly super?: boolean;
	readonly sequence?: string;
};

const MODIFIER_ORDER = ["ctrl", "alt", "shift", "super"] as const;

export function chordFromKeyEvent(event: KeyEventLike): string | null {
	const rawName = event.name;
	if (rawName === "") {
		return null;
	}
	let name = rawName;
	let ctrl = event.ctrl === true;
	if (name === "return") {
		name = "enter";
		ctrl = false;
	}
	if (name === "escape") {
		name = "escape";
	}
	let shift = event.shift === true;
	if (name.length === 1 && /[A-Z]/.test(name)) {
		name = name.toLowerCase();
		shift = true;
	}
	if (SYMBOL_KEYS.has(name)) {
		shift = false;
	}
	const modifiers = new Set<string>();
	if (ctrl) modifiers.add("ctrl");
	if (event.meta === true) modifiers.add("alt");
	if (shift) modifiers.add("shift");
	if (event.super === true) modifiers.add("super");
	if (name === "space" || name === " ") {
		name = "space";
	}
	const ordered = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
	const chord = [...ordered, name].join("+");
	return parseChord(chord) ?? chord;
}

export function chordDispatchKey(chord: string | null): string | null {
	if (chord === null || chord === "") return null;
	return chord;
}
