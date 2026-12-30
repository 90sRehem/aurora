import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
	lstatSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { SidebarMode } from "@aurora/domain";

export type StoredUiState = {
	readonly version: 1;
	readonly left: {
		readonly mode: SidebarMode;
		readonly width: number;
		readonly sessionsOpen: boolean;
		readonly projectsOpen: boolean;
		readonly showSettled: boolean;
	};
	readonly right: {
		readonly mode: "expanded" | "hidden";
		readonly width: number;
		readonly tab: "needs" | "files" | "diff" | "limits";
	};
	readonly center: {
		readonly tab: "chat" | "board" | "editor";
		readonly editorPath: string | null;
	};
	readonly activeSessionId: string | null;
	readonly boardFilter: string | null;
	readonly smartZoneCollapsed: boolean;
};

export function defaultUiState(): StoredUiState {
	return {
		version: 1,
		left: {
			mode: "expanded",
			width: 26,
			sessionsOpen: true,
			projectsOpen: true,
			showSettled: false,
		},
		right: { mode: "expanded", width: 42, tab: "needs" },
		center: { tab: "chat", editorPath: null },
		activeSessionId: null,
		boardFilter: null,
		smartZoneCollapsed: false,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSidebarMode(value: unknown): value is SidebarMode {
	return value === "expanded" || value === "rail" || value === "hidden";
}

export function parseUiState(raw: unknown): StoredUiState {
	const base = defaultUiState();
	if (!isRecord(raw) || raw.version !== 1) {
		return base;
	}
	const left = isRecord(raw.left) ? raw.left : {};
	const right = isRecord(raw.right) ? raw.right : {};
	const center = isRecord(raw.center) ? raw.center : {};
	const leftMode = isSidebarMode(left.mode) ? left.mode : base.left.mode;
	const leftWidth =
		typeof left.width === "number" && Number.isFinite(left.width)
			? Math.min(42, Math.max(18, Math.round(left.width)))
			: base.left.width;
	const rightWidth =
		typeof right.width === "number" && Number.isFinite(right.width)
			? Math.min(60, Math.max(28, Math.round(right.width)))
			: base.right.width;
	const rightMode = right.mode === "hidden" ? "hidden" : right.mode === "expanded" ? "expanded" : base.right.mode;
	const rightTab =
		right.tab === "needs" || right.tab === "files" || right.tab === "diff" || right.tab === "limits"
			? right.tab
			: base.right.tab;
	const centerTab =
		center.tab === "chat" || center.tab === "board" || center.tab === "editor"
			? center.tab
			: base.center.tab;
	return {
		version: 1,
		left: {
			mode: leftMode,
			width: leftWidth,
			sessionsOpen: typeof left.sessionsOpen === "boolean" ? left.sessionsOpen : base.left.sessionsOpen,
			projectsOpen: typeof left.projectsOpen === "boolean" ? left.projectsOpen : base.left.projectsOpen,
			showSettled: typeof left.showSettled === "boolean" ? left.showSettled : base.left.showSettled,
		},
		right: { mode: rightMode, width: rightWidth, tab: rightTab },
		center: {
			tab: centerTab,
			editorPath: typeof center.editorPath === "string" ? center.editorPath : null,
		},
		activeSessionId: typeof raw.activeSessionId === "string" ? raw.activeSessionId : null,
		boardFilter: typeof raw.boardFilter === "string" ? raw.boardFilter : null,
		smartZoneCollapsed: raw.smartZoneCollapsed === true,
	};
}

export function uiStatePath(stateDir: string): string {
	return join(stateDir, "tui-state.json");
}

export function readUiState(path: string): StoredUiState {
	try {
		const stats = lstatSync(path);
		if (!stats.isFile() || stats.size > 65536) {
			return defaultUiState();
		}
		return parseUiState(JSON.parse(readFileSync(path, "utf8")) as unknown);
	} catch {
		return defaultUiState();
	}
}

export function writeUiState(path: string, state: StoredUiState): void {
	mkdirSync(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
	const payload = Buffer.from(JSON.stringify(state), "utf8");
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
