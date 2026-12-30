const ESC = 0x1b;
const BEL = 0x07;
const MAX_SEQUENCE = 4096;

type StateKind = "normal" | "esc" | "csi" | "osc" | "string";

type SanitizerState = {
	kind: StateKind;
	length: number;
	sawEsc: boolean;
};

function newState(): SanitizerState {
	return { kind: "normal", length: 0, sawEsc: false };
}

function isBidiControl(code: number): boolean {
	return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

function isRemovedControl(code: number): boolean {
	if (code === 0x0a || code === 0x09) {
		return false;
	}
	if (code < 0x20 || code === 0x7f) {
		return true;
	}
	return code >= 0x80 && code <= 0x9f;
}

function c1Introducer(code: number): StateKind | null {
	if (code === 0x9b) return "csi";
	if (code === 0x9d) return "osc";
	if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) return "string";
	return null;
}

function reset(state: SanitizerState): void {
	state.kind = "normal";
	state.length = 0;
	state.sawEsc = false;
}

function feed(state: SanitizerState, input: string, out: string[]): void {
	for (const character of input) {
		const code = character.codePointAt(0) ?? 0;
		if (state.kind === "esc") {
			if (character === "[") {
				state.kind = "csi";
				state.length = 0;
				continue;
			}
			if (character === "]") {
				state.kind = "osc";
				state.length = 0;
				state.sawEsc = false;
				continue;
			}
			if (character === "P" || character === "_" || character === "^" || character === "X") {
				state.kind = "string";
				state.length = 0;
				state.sawEsc = false;
				continue;
			}
			if (character === "\\") {
				reset(state);
				continue;
			}
			if (character === "\n") {
				reset(state);
				out.push("\n");
				continue;
			}
			if (code === ESC) {
				state.kind = "esc";
				continue;
			}
			reset(state);
			continue;
		}
		if (state.kind === "csi") {
			if (character === "\n") {
				reset(state);
				out.push("\n");
				continue;
			}
			state.length += 1;
			if (code >= 0x40 && code <= 0x7e) {
				reset(state);
				continue;
			}
			if (state.length > MAX_SEQUENCE) {
				reset(state);
			}
			continue;
		}
		if (state.kind === "osc" || state.kind === "string") {
			if (character === "\n") {
				reset(state);
				out.push("\n");
				continue;
			}
			state.length += 1;
			if (state.kind === "osc" && code === BEL) {
				reset(state);
				continue;
			}
			if (state.sawEsc && character === "\\") {
				reset(state);
				continue;
			}
			state.sawEsc = code === ESC;
			if (state.length > MAX_SEQUENCE) {
				reset(state);
			}
			continue;
		}
		if (code === ESC) {
			state.kind = "esc";
			state.length = 0;
			state.sawEsc = false;
			continue;
		}
		const c1 = c1Introducer(code);
		if (c1 !== null) {
			state.kind = c1;
			state.length = 0;
			state.sawEsc = false;
			continue;
		}
		if (isBidiControl(code)) {
			out.push(" ");
			continue;
		}
		if (isRemovedControl(code)) {
			continue;
		}
		out.push(character);
	}
}

export function sanitizeDisplay(input: string): string {
	const state = newState();
	const out: string[] = [];
	feed(state, input, out);
	return out.join("");
}

export type DisplaySanitizer = {
	push(chunk: Uint8Array | string): string;
	flush(): string;
	reset(): void;
};

export function createDisplaySanitizer(): DisplaySanitizer {
	const decoder = new TextDecoder("utf-8");
	let state = newState();
	function push(chunk: Uint8Array | string): string {
		const text =
			typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
		if (text === "") {
			return "";
		}
		const out: string[] = [];
		feed(state, text, out);
		return out.join("");
	}
	return {
		push,
		flush() {
			const tail = decoder.decode();
			if (tail === "") {
				return "";
			}
			const out: string[] = [];
			feed(state, tail, out);
			return out.join("");
		},
		reset() {
			state = newState();
		},
	};
}
