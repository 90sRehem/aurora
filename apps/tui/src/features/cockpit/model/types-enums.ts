export type ShellMode = "NORMAL" | "INSERT" | "TERM";
export type FocusPane =
	| "sessions"
	| "projects"
	| "board"
	| "chat"
	| "editor"
	| "needs"
	| "files"
	| "diff"
	| "limits"
	| "terminal";
export type CenterTab = "chat" | "board" | "editor";
export type RightTab = "needs" | "files" | "diff" | "limits";
