export type SidebarMode = "expanded" | "rail" | "hidden";
export type ComputedLeftMode = SidebarMode | "drawer";
export type Breakpoint = "ultrawide" | "desktop" | "laptop" | "half";

export type LayoutInput = {
	readonly left: { readonly mode: SidebarMode; readonly width: number };
	readonly right: { readonly mode?: "expanded" | "hidden"; readonly open?: boolean; readonly width: number };
	readonly center?: { readonly tab?: "chat" | "board" | "editor" };
	readonly editor?: { readonly open?: boolean; readonly splitOpen?: boolean };
	readonly editorOpen?: boolean;
	readonly editorSplitOpen?: boolean;
	readonly smartZoneCollapsed?: boolean;
};

export type ComputedLayout = {
	readonly cols: number;
	readonly breakpoint: Breakpoint;
	readonly left: {
		readonly mode: ComputedLeftMode;
		readonly width: number;
		readonly drawer: boolean;
	};
	readonly right: {
		readonly mode: "expanded" | "hidden" | "drawer";
		readonly width: number;
		readonly drawer: boolean;
	};
	readonly center: {
		readonly width: number;
		readonly editor: "split" | "tab" | "none";
		readonly tab: "chat" | "board" | "editor";
		readonly splitOpen: boolean;
		readonly splitRatio: number;
	};
	readonly smartZone: "expanded" | "icon";
	readonly statusBar: "full" | "compact";
};

export const LEFT_WIDTH_MIN = 18;
export const LEFT_WIDTH_MAX = 42;
export const RIGHT_WIDTH_MIN = 28;
export const RIGHT_WIDTH_MAX = 60;
export const CENTER_MIN = 40;
export const CENTER_MIN_SPLIT = 64;

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function splitOpen(input: LayoutInput): boolean {
	if (input.editorSplitOpen !== undefined) return input.editorSplitOpen;
	if (input.editor?.splitOpen !== undefined) return input.editor.splitOpen;
	if (input.editorOpen !== undefined) return input.editorOpen;
	return input.editor?.open === true;
}

function rightVisible(input: LayoutInput): boolean {
	if (input.right.open !== undefined) return input.right.open;
	if (input.right.mode !== undefined) return input.right.mode !== "hidden";
	return true;
}

export function layoutFor(cols: number, input: LayoutInput): ComputedLayout {
	const storedLeftMode = input.left.mode;
	const storedLeftWidth = clamp(Math.round(input.left.width), LEFT_WIDTH_MIN, LEFT_WIDTH_MAX);
	const storedRightWidth = clamp(Math.round(input.right.width), RIGHT_WIDTH_MIN, RIGHT_WIDTH_MAX);
	const rightOpen = rightVisible(input);
	const split = splitOpen(input);
	const tab = input.center?.tab ?? "chat";
	const smartCollapsed = input.smartZoneCollapsed === true;

	if (cols >= 155) {
		let leftMode: SidebarMode = storedLeftMode;
		let leftWidth = storedLeftWidth;
		const rightMode: "expanded" | "hidden" = rightOpen ? "expanded" : "hidden";
		let rightWidth = storedRightWidth;
		const threshold = split ? CENTER_MIN_SPLIT : CENTER_MIN;
		const centerWidth = (): number =>
			cols -
			(leftMode === "hidden" ? 0 : leftMode === "rail" ? 5 : leftWidth) -
			(rightMode === "hidden" ? 0 : rightWidth);
		if (centerWidth() < threshold && rightMode !== "hidden" && rightWidth > RIGHT_WIDTH_MIN) {
			rightWidth = RIGHT_WIDTH_MIN;
		}
		if (centerWidth() < threshold && leftMode === "expanded" && leftWidth > LEFT_WIDTH_MIN) {
			leftWidth = LEFT_WIDTH_MIN;
		}
		if (centerWidth() < threshold && leftMode === "expanded") {
			leftMode = "rail";
		}
		return {
			cols,
			breakpoint: "ultrawide",
			left: { mode: leftMode, width: leftMode === "rail" ? 5 : leftMode === "hidden" ? 0 : leftWidth, drawer: false },
			right: { mode: rightMode, width: rightMode === "hidden" ? 0 : rightWidth, drawer: false },
			center: {
				width: centerWidth(),
				editor: "split",
				tab,
				splitOpen: split,
				splitRatio: 0.5,
			},
			smartZone: smartCollapsed ? "icon" : "expanded",
			statusBar: "full",
		};
	}

	if (cols >= 120) {
		let leftMode: SidebarMode = storedLeftMode;
		let leftWidth = storedLeftWidth;
		const rightMode: "expanded" | "hidden" = rightOpen ? "expanded" : "hidden";
		let rightWidth = storedRightWidth;
		if (split) {
			leftWidth = Math.min(leftWidth, 24);
			rightWidth = Math.min(rightWidth, 32);
		}
		const threshold = split ? CENTER_MIN_SPLIT : CENTER_MIN;
		const centerWidth = (): number =>
			cols -
			(leftMode === "hidden" ? 0 : leftMode === "rail" ? 5 : leftWidth) -
			(rightMode === "hidden" ? 0 : rightWidth);
		if (centerWidth() < threshold && rightMode !== "hidden" && rightWidth > RIGHT_WIDTH_MIN) {
			rightWidth = RIGHT_WIDTH_MIN;
		}
		if (centerWidth() < threshold && leftMode === "expanded" && leftWidth > LEFT_WIDTH_MIN) {
			leftWidth = LEFT_WIDTH_MIN;
		}
		if (centerWidth() < threshold && leftMode === "expanded") {
			leftMode = "rail";
		}
		return {
			cols,
			breakpoint: "desktop",
			left: { mode: leftMode, width: leftMode === "rail" ? 5 : leftMode === "hidden" ? 0 : leftWidth, drawer: false },
			right: { mode: rightMode, width: rightMode === "hidden" ? 0 : rightWidth, drawer: false },
			center: {
				width: centerWidth(),
				editor: "split",
				tab,
				splitOpen: split,
				splitRatio: 0.5,
			},
			smartZone: smartCollapsed || split ? "icon" : "expanded",
			statusBar: "full",
		};
	}

	if (cols >= 90) {
		const drawerWidth = Math.min(42, Math.max(0, cols - 10));
		return {
			cols,
			breakpoint: "laptop",
			left: { mode: "rail", width: 5, drawer: false },
			right: { mode: rightOpen ? "drawer" : "hidden", width: rightOpen ? drawerWidth : 0, drawer: rightOpen },
			center: {
				width: cols - 5,
				editor: "tab",
				tab,
				splitOpen: false,
				splitRatio: 0.5,
			},
			smartZone: smartCollapsed ? "icon" : "expanded",
			statusBar: "full",
		};
	}

	const leftDrawerWidth = Math.min(24, Math.max(0, cols - 10));
	const rightDrawerWidth = Math.min(42, Math.max(0, cols - 10));
	return {
		cols,
		breakpoint: "half",
		left: { mode: "drawer", width: leftDrawerWidth, drawer: true },
		right: { mode: rightOpen ? "drawer" : "hidden", width: rightOpen ? rightDrawerWidth : 0, drawer: rightOpen },
		center: {
			width: cols,
			editor: "tab",
			tab,
			splitOpen: false,
			splitRatio: 0.5,
		},
		smartZone: "icon",
		statusBar: "compact",
	};
}
