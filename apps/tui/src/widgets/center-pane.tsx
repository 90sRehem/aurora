import type { Entry, ThemePalette } from "@aurora/contracts";
import { sanitizeDisplay } from "@aurora/domain";
import type { CockpitController } from "../features/cockpit";
import type { ComputedLayout } from "@aurora/domain";
import type { CenterTab, FocusPane, ShellMode } from "./widget-types";

export type CenterPaneProps = {
	readonly controller: CockpitController;
	readonly palette: ThemePalette;
	readonly background: string | undefined;
	readonly layout: ComputedLayout;
	readonly borderColor: string;
	readonly headerColor: string;
	readonly projectLabel: string;
	readonly sessionTitle: string;
	readonly focus: FocusPane;
	readonly mode: ShellMode;
	readonly centerTab: CenterTab;
	readonly width: number;
};

function payloadText(entry: Entry): string {
	const payload = entry.payload as Record<string, unknown>;
	if (entry.kind === "message" || entry.kind === "follow_up") {
		return typeof payload.text === "string" ? payload.text : "";
	}
	if (entry.kind === "tool_call") {
		return `${typeof payload.tool === "string" ? payload.tool : "tool"} ${typeof payload.argsPreview === "string" ? payload.argsPreview : ""}`;
	}
	if (entry.kind === "tool_result") {
		return typeof payload.outputPreview === "string" ? payload.outputPreview : "";
	}
	if (entry.kind === "notice") {
		return typeof payload.text === "string" ? payload.text : "";
	}
	if (entry.kind === "interrupt") {
		return typeof payload.text === "string" ? payload.text : "";
	}
	return "";
}

function entryGlyph(entry: Entry): string {
	if (entry.role === "user") return "você";
	if (entry.role === "assistant") return "◆";
	if (entry.role === "tool") return "⚙";
	return "·";
}

export function CenterPane(props: CenterPaneProps) {
	const { controller, palette } = props;
	const state = controller.state;
	const bg = props.background;
	const composerFocused =
		props.mode === "INSERT" &&
		props.focus === "chat" &&
		props.centerTab === "chat" &&
		state.overlay.kind === "none" &&
		state.form.kind === "none" &&
		state.confirm.kind === "none";
	const inputBg = bg;
	const tabItems = ["1 Chat", "2 Board", "3 Editor"];
	if (props.centerTab === "chat") {
		return (
			<box
				flexGrow={1}
				flexDirection="column"
				border
				borderStyle="single"
				borderColor={props.borderColor}
				backgroundColor={bg}
				overflow="hidden"
			>
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{`CHAT · ${sanitizeDisplay(props.projectLabel)} / ${sanitizeDisplay(props.sessionTitle)}`}
				</text>
				<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
					{`${tabItems.map((label, index) => (index === 0 ? `[${label}]` : label)).join("  ")}  >_ Term`}
				</text>
				<scrollbox
					flexGrow={1}
					flexDirection="column"
					backgroundColor={bg}
					stickyScroll
					stickyStart="bottom"
				>
					{state.entries.map((entry) => (
						<text key={`entry-${entry.seq}`} fg={palette.fg} bg={bg}>
							{`${entryGlyph(entry)} ${sanitizeDisplay(payloadText(entry))}`}
						</text>
					))}
					{state.fragment !== null ? (
						<text fg={palette.fg} bg={bg}>
							{`◆ ${sanitizeDisplay(state.fragment.text)}`}
						</text>
					) : null}
				</scrollbox>
				<box flexDirection="column" backgroundColor={bg} flexShrink={0}>
					<textarea
						key={state.composerRevision}
						ref={controller.composerRef}
						focused={composerFocused}
						initialValue=""
						placeholder="Digite sua mensagem…"
						height={3}
						textColor={palette.fg}
						backgroundColor={inputBg}
						placeholderColor={palette.fgDim}
						cursorColor={palette.accent}
						selectionBg={palette.selectionBg}
						selectionFg={palette.selectionFg}
						onContentChange={() => {
							controller.actions.setDraft(controller.composerRef.current?.plainText ?? "");
						}}
					/>
					<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
						{"Alt+Enter nova linha · Enter envia"}
					</text>
				</box>
			</box>
		);
	}
	if (props.centerTab === "board") {
		const activeFilter = state.stored.boardFilter;
		const pills: Array<{ id: string | null; label: string }> = [
			{ id: null, label: "Todos os projetos" },
			...state.projects.map((project) => ({ id: project.id, label: sanitizeDisplay(project.name) })),
		];
		return (
			<box
				flexGrow={1}
				flexDirection="column"
				border
				borderStyle="single"
				borderColor={props.borderColor}
				backgroundColor={bg}
				overflow="hidden"
			>
				<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
					{"▤ Board"}
				</text>
				<text fg={palette.fgMuted} bg={bg} wrapMode="none" truncate>
					{`${pills
						.map((pill) => (pill.id === activeFilter ? `[${pill.label}]` : pill.label))
						.join("  ")}  [f]`}
				</text>
				<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
					{"[f] alternar pill"}
				</text>
				<text fg={palette.fg} bg={bg} wrapMode="none">
					{"Board do FactoryRun - disponível no slice FactoryRun"}
				</text>
			</box>
		);
	}
	return (
		<box
			flexGrow={1}
			flexDirection="column"
			border
			borderStyle="single"
			borderColor={props.borderColor}
			backgroundColor={bg}
			overflow="hidden"
		>
			<text fg={props.headerColor} bg={bg} wrapMode="none" truncate>
				{`3 Editor · ${sanitizeDisplay(state.stored.center.editorPath ?? "")}`}
			</text>
			<text fg={palette.fgDim} bg={bg} wrapMode="none" truncate>
				{"somente leitura"}
			</text>
		</box>
	);
}
