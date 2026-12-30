import type { TextareaRenderable } from "@opentui/core";
import type {
	Approval,
	ConfigView,
	Entry,
	MessageReceipt,
	ModelInfo,
	Project,
	Session,
	Turn,
} from "@aurora/contracts";
import type { StoredUiState } from "../../../shared/state-file";
import type { CenterTab, FocusPane, RightTab, ShellMode } from "./types-enums";

export type ModelPickerState = {
	readonly models: readonly ModelInfo[];
	readonly selectedModel: number;
	readonly selectedThinking: number;
	readonly selectedPermission: "ask" | "auto";
	readonly loading: boolean;
	readonly error: string | null;
};

export type TerminalViewState = {
	readonly open: boolean;
	readonly input: string;
	readonly lines: readonly string[];
	readonly omittedBytes: number;
	readonly running: boolean;
	readonly leaderExited: boolean;
	readonly status: string | null;
	readonly unavailable: string | null;
	readonly rootPath: string | null;
	readonly rootLabel: string | null;
};

export type HandoffSwitchState = {
	readonly requestId: string;
	readonly fromSessionId: string;
	readonly fromTitle: string;
	readonly newSessionId: string;
	readonly draft: string;
};

export type CockpitOverlay =
	| { readonly kind: "none" }
	| { readonly kind: "leader" }
	| { readonly kind: "next" }
	| { readonly kind: "model_picker"; readonly picker: ModelPickerState }
	| {
			readonly kind: "palette";
			readonly query: string;
			readonly scopeIndex: number;
			readonly selected: number;
	  };

export type PaletteItem = {
	readonly id: string;
	readonly label: string;
	readonly chord: string;
	readonly scope: string;
	readonly run: () => void;
};

export type FormState =
	| { readonly kind: "none" }
	| {
			readonly kind: "new_session";
			readonly projectId: string | null;
			readonly title: string;
			readonly isolated: boolean;
			readonly field: "project" | "title" | "isolated";
			readonly error: string | null;
	  }
	| {
			readonly kind: "register_project";
			readonly rootPath: string;
			readonly name: string;
			readonly field: "rootPath" | "name";
			readonly error: string | null;
	  };

export type ConfirmState =
	| { readonly kind: "none" }
	| {
			readonly kind: "discard_worktree" | "discard_ignored";
			readonly sessionId: string;
			readonly title: string;
			readonly lines: readonly string[];
			readonly confirmDigest: string | null;
			readonly confirmPath: string | null;
			readonly armedAt: number;
			readonly error: string | null;
	  };

export type FilesViewState = {
	readonly root: { readonly kind: string; readonly label: string; readonly path: string } | null;
	readonly scope: "projects_root" | "project" | "session" | null;
	readonly id: string | null;
	readonly path: string;
	readonly entries: readonly {
		readonly name: string;
		readonly kind: "file" | "dir" | "symlink" | "other";
		readonly size: number;
		readonly git: "M" | "A" | "?" | null;
		readonly sensitive: boolean;
	}[];
	readonly truncated: boolean;
	readonly selected: number;
	readonly loading: boolean;
	readonly error: string | null;
};

export type DiffViewState = {
	readonly files: readonly {
		readonly path: string;
		readonly status: "M" | "A" | "D" | "R" | "?";
		readonly added: number;
		readonly removed: number;
		readonly binary: boolean;
		readonly contentOmitted: "sensitive" | "symlink" | "not_regular" | null;
	}[];
	readonly unifiedDiff: string;
	readonly truncated: boolean;
	readonly worktreePath: string | null;
	readonly selected: number;
	readonly loading: boolean;
	readonly error: string | null;
};

export type EditorViewState = {
	readonly path: string;
	readonly text: string;
	readonly size: number;
	readonly binary: boolean;
	readonly contentOmitted: string | null;
	readonly truncated: boolean;
	readonly loading: boolean;
	readonly error: string | null;
	readonly scroll: number;
};

export type CockpitState = {
	readonly booted: boolean;
	readonly config: ConfigView | null;
	readonly sessions: readonly Session[];
	readonly projects: readonly Project[];
	readonly approvals: readonly Approval[];
	readonly activeSessionId: string | null;
	readonly activeProjectId: string | null;
	readonly entries: readonly Entry[];
	readonly turns: readonly Turn[];
	readonly fragment: { readonly turnId: string; readonly text: string } | null;
	readonly mode: ShellMode;
	readonly focus: FocusPane;
	readonly centerTab: CenterTab;
	readonly rightTab: RightTab;
	readonly stored: StoredUiState;
	readonly draft: string;
	readonly composerRevision: number;
	readonly overlay: CockpitOverlay;
	readonly form: FormState;
	readonly confirm: ConfirmState;
	readonly statusMessage: string | null;
	readonly banner: string | null;
	readonly connectionBanner: string | null;
	readonly connected: boolean;
	readonly leftDrawerOpen: boolean;
	readonly rightDrawerOpen: boolean;
	readonly rootLabel: string | null;
	readonly rootPath: string | null;
	readonly rootKind: string | null;
	readonly rootScope: "projects_root" | "project" | "session" | null;
	readonly rootId: string | null;
	readonly recentFiles: readonly string[];
	readonly skills: readonly { readonly name: string; readonly path: string }[];
	readonly turnSettleVersion: number;
	readonly focusedApprovalId: string | null;
	readonly approvalNotice: { readonly approvalId: string; readonly text: string } | null;
	readonly noteField: { readonly approvalId: string; readonly text: string; readonly error: string | null } | null;
	readonly files: FilesViewState;
	readonly diff: DiffViewState;
	readonly expandedDiffSeqs: readonly number[];
	readonly editor: EditorViewState;
	readonly editorScope: "projects_root" | "project" | "session" | null;
	readonly editorId: string | null;
	readonly focusedCardSeq: number | null;
	readonly handoffSwitch: HandoffSwitchState | null;
	readonly terminal: TerminalViewState;
	readonly instanceId: string | null;
	readonly daemonVersion: number;
	readonly lastSeq: number;
	readonly sessionListVersion: number;
	readonly now: number;
};

export type CockpitActions = {
	readonly setDraft: (text: string) => void;
	readonly submitDraft: () => Promise<void>;
	readonly abortActive: () => Promise<void>;
	readonly quit: () => void;
	readonly setMode: (mode: ShellMode) => void;
	readonly setFocus: (focus: FocusPane) => void;
	readonly selectSession: (id: string) => void;
	readonly selectProjectContext: (id: string | null) => void;
	readonly setCenterTab: (tab: CenterTab) => void;
	readonly setRightTab: (tab: RightTab) => void;
	readonly toggleLeftSidebar: () => void;
	readonly cycleLeftSidebar: () => void;
	readonly toggleRightSidebar: () => void;
	readonly setLeftWidth: (width: number) => void;
	readonly setRightWidth: (width: number) => void;
	readonly openOverlay: (overlay: CockpitOverlay) => void;
	readonly closeOverlay: () => void;
	readonly setStatusMessage: (message: string | null) => void;
	readonly triggerHandoff: () => void;
	readonly openModelPicker: () => void;
	readonly toggleSmartZone: () => void;
	readonly handleSessionEvent: (event: { readonly event: string; readonly data: unknown; readonly replay?: boolean }) => void;
	readonly handleDaemonEvent: (event: { readonly event: string; readonly data: unknown }) => void;
	readonly handleApprovalEvent: (event: { readonly event: string; readonly data: unknown }) => void;
	readonly onQuit: () => void;
};

export type CockpitController = {
	readonly state: CockpitState;
	readonly actions: CockpitActions;
	readonly width: number;
	readonly height: number;
	readonly composerRef: { readonly current: TextareaRenderable | null };
	readonly paletteScopes: readonly string[];
	readonly paletteItems: readonly PaletteItem[];
	readonly paletteVisibleItems: readonly PaletteItem[];
	readonly leaderHelp: readonly { readonly action: string; readonly chord: string; readonly label: string }[];
	readonly leaderUi: "both" | "hints" | "which-key";
};

export type ReceiptSummary = Pick<
	MessageReceipt,
	"requestId" | "turnId" | "seq" | "currentStatus"
>;
