import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createDisplaySanitizer, sanitizeDisplay } from "@aurora/domain";

export const TERMINAL_MAX_LINES = 2000;
export const TERMINAL_MAX_LINE_CHARS = 4096;
export const TERMINAL_MAX_RING_BYTES = 1024 * 1024;
export const TERMINAL_MAX_INPUT_ROWS = 4;
export const TERMINAL_CHIPS = ["git status", "bun test", "gh pr view"] as const;

export type TerminalReadableStream = {
	on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
	pause(): void;
	resume(): void;
	destroy?(): void;
};

export type TerminalChildProcess = {
	readonly pid?: number;
	readonly stdout: TerminalReadableStream | null;
	readonly stderr: TerminalReadableStream | null;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	kill?(signal?: string): boolean;
};

export type TerminalProcessGroup = {
	alive(pgid: number): boolean;
	signal(pgid: number, signal: "SIGTERM" | "SIGKILL"): void;
};

export type TerminalRecord = {
	readonly pgid: number;
	readonly pid: number;
	readonly starttime: string;
	readonly root: string;
};

const encoder = new TextEncoder();

function byteLength(text: string): number {
	return encoder.encode(text).length;
}

export class TerminalOutputBuffer {
	readonly #lines: string[] = [];
	#bytes = 0;
	#droppedBytes = 0;
	#sanitizers: Record<"stdout" | "stderr", ReturnType<typeof createDisplaySanitizer>> = {
		stdout: createDisplaySanitizer(),
		stderr: createDisplaySanitizer(),
	};
	#partials: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };

	push(stream: "stdout" | "stderr", chunk: Uint8Array | string): void {
		const sanitizer = this.#sanitizers[stream];
		const text = sanitizer.push(chunk);
		if (text === "") return;
		let current = this.#partials[stream];
		for (const character of text) {
			if (character === "\n") {
				this.#commit(current);
				current = "";
				continue;
			}
			if (current.length < TERMINAL_MAX_LINE_CHARS) {
				current += character;
			}
		}
		this.#partials[stream] = current;
	}

	appendLine(text: string): void {
		this.#commit(sanitizeDisplay(text));
	}

	endCommand(): void {
		for (const stream of ["stdout", "stderr"] as const) {
			if (this.#partials[stream] !== "") {
				this.#commit(this.#partials[stream]);
				this.#partials[stream] = "";
			}
			this.#sanitizers[stream] = createDisplaySanitizer();
		}
	}

	#commit(line: string): void {
		this.#lines.push(line);
		this.#bytes += byteLength(line) + 1;
		while (
			this.#lines.length > TERMINAL_MAX_LINES ||
			this.#bytes > TERMINAL_MAX_RING_BYTES
		) {
			const removed = this.#lines.shift();
			if (removed === undefined) break;
			const removedBytes = byteLength(removed) + 1;
			this.#bytes -= removedBytes;
			this.#droppedBytes += removedBytes;
		}
	}

	snapshot(): { readonly lines: readonly string[]; readonly omittedBytes: number } {
		const visible = [...this.#lines];
		for (const stream of ["stdout", "stderr"] as const) {
			const partial = this.#partials[stream];
			if (partial !== "") visible.push(partial);
		}
		const lines = visible.slice(Math.max(0, visible.length - TERMINAL_MAX_LINES));
		return { lines, omittedBytes: this.#droppedBytes };
	}
}

export function defaultTerminalProcessGroup(): TerminalProcessGroup {
	return {
		alive(pgid: number): boolean {
			try {
				process.kill(-pgid, 0);
				return true;
			} catch (error) {
				return (error as NodeJS.ErrnoException).code === "EPERM";
			}
		},
		signal(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
			try {
				process.kill(-pgid, signal);
			} catch {
				// The group is already gone.
			}
		},
	};
}

export function defaultReadProcStarttime(pid: number): string | null {
	try {
		const content = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = content.lastIndexOf(")");
		if (close === -1) return null;
		const rest = content.slice(close + 2).trim().split(/\s+/);
		return rest[19] ?? null;
	} catch {
		return null;
	}
}

export function defaultReadGroupStarttime(pgid: number): string | null {
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return null;
	}
	let latest: bigint | null = null;
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue;
		try {
			const content = readFileSync(`/proc/${entry}/stat`, "utf8");
			const close = content.lastIndexOf(")");
			if (close === -1) continue;
			const rest = content.slice(close + 2).trim().split(/\s+/);
			if (Number(rest[2]) !== pgid) continue;
			const start = rest[19];
			if (start === undefined || !/^\d+$/.test(start)) continue;
			const value = BigInt(start);
			if (latest === null || value > latest) latest = value;
		} catch {
			// The process may have exited.
		}
	}
	return latest === null ? null : latest.toString();
}

export function terminalRecordsPath(statePath: string): string {
	return join(dirname(statePath), "tui-terminal.json");
}

const terminalGroupKillers = new Set<() => void>();

export function registerTerminalGroupKiller(killer: () => void): () => void {
	terminalGroupKillers.add(killer);
	return () => {
		terminalGroupKillers.delete(killer);
	};
}

export function killRegisteredTerminalGroups(): void {
	for (const killer of Array.from(terminalGroupKillers)) {
		try {
			killer();
		} catch {
			// Best-effort cleanup on shutdown.
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readTerminalRecords(path: string): readonly TerminalRecord[] {
	try {
		const stats = lstatSync(path);
		if (!stats.isFile() || stats.size > 65536) return [];
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		const records: TerminalRecord[] = [];
		for (const raw of parsed) {
			if (!isRecord(raw)) continue;
			if (
				typeof raw.pgid !== "number" ||
				typeof raw.pid !== "number" ||
				typeof raw.starttime !== "string" ||
				typeof raw.root !== "string"
			) {
				continue;
			}
			records.push({
				pgid: raw.pgid,
				pid: raw.pid,
				starttime: raw.starttime,
				root: raw.root,
			});
		}
		return records;
	} catch {
		return [];
	}
}

export function writeTerminalRecords(path: string, records: readonly TerminalRecord[]): void {
	if (records.length === 0) {
		try {
			unlinkSync(path);
		} catch {
			// There was no record file.
		}
		return;
	}
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	const payload = Buffer.from(JSON.stringify(records), "utf8");
	const fd = openSync(temp, "wx", 0o600);
	try {
		writeSync(fd, payload);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// The temp file may already be gone.
		}
		throw error;
	}
}

export function escapeNonAsciiCommand(command: string): string {
	let output = "";
	for (const character of command) {
		const code = character.codePointAt(0) ?? 0;
		if (code >= 0x20 && code <= 0x7e) {
			output += character === "\\" ? "\\\\" : character;
			continue;
		}
		if (code <= 0xffff) {
			output += `\\u${code.toString(16).padStart(4, "0")}`;
			continue;
		}
		const value = code - 0x10000;
		const high = 0xd800 + (value >> 10);
		const low = 0xdc00 + (value & 0x3ff);
		output += `\\u${high.toString(16).padStart(4, "0")}\\u${low.toString(16).padStart(4, "0")}`;
	}
	return output;
}

export function terminalPasteText(raw: string): string {
	let output = "";
	for (const character of raw) {
		const code = character.codePointAt(0) ?? 0;
		if (
			code === 0x0a ||
			code === 0x0d ||
			code < 0x20 ||
			code === 0x7f ||
			(code >= 0x80 && code <= 0x9f) ||
			code === 0x2028 ||
			code === 0x2029
		) {
			output += " ";
			continue;
		}
		output += character;
	}
	return output;
}

export function wrapTerminalText(text: string, width: number): readonly string[] {
	const safeWidth = Math.max(1, Math.floor(width));
	const rows: string[] = [];
	let current = "";
	let count = 0;
	for (const character of text) {
		if (count >= safeWidth) {
			rows.push(current);
			current = "";
			count = 0;
		}
		current += character;
		count += 1;
	}
	rows.push(current);
	return rows;
}

export function terminalLineFits(text: string, width: number): boolean {
	return wrapTerminalText(text, width).length <= TERMINAL_MAX_INPUT_ROWS;
}

export function trimTerminalInputRows(rows: readonly string[]): readonly string[] {
	if (rows.length <= TERMINAL_MAX_INPUT_ROWS) return rows;
	return rows.slice(rows.length - TERMINAL_MAX_INPUT_ROWS);
}
