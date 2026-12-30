import { describe, expect, test } from "bun:test";
import {
	KEYBIND_CATALOG,
	KEYBIND_SCOPES,
	chordFromKeyEvent,
	createDisplaySanitizer,
	layoutFor,
	parseChord,
	resolveBackground,
	resolveKeymap,
	sanitizeDisplay,
	validateKeybindings,
	keybindsDoctor,
} from "../src/index";

describe("chord grammar", () => {
	test("canonicalizes modifiers and letter case", () => {
		expect(parseChord("shift+ctrl+P")).toBe("ctrl+shift+p");
		expect(parseChord("N")).toBe("shift+n");
		expect(parseChord("shift+N")).toBe("shift+n");
		expect(parseChord("Ctrl+Enter")).toBe("ctrl+enter");
		expect(parseChord("ctrl+plus")).toBe("ctrl+plus");
		expect(parseChord("super+alt+9")).toBe("alt+super+9");
		expect(parseChord("<")).toBe("<");
		expect(parseChord(">")).toBe(">");
		expect(parseChord("!")).toBe("!");
		expect(parseChord("shift+s")).toBe("shift+s");
	});

	test("rejects malformed chords", () => {
		for (const chord of ["ctrl++", "ctrl+ctrl+a", "ctrl+", "hyper+a", "F13", "", "é"]) {
			expect(parseChord(chord)).toBeNull();
		}
	});
});

describe("v10 keymap catalog", () => {
	test("holds the documented scopes, defaults and no doctor finding", () => {
		expect(KEYBIND_SCOPES).toEqual([
			"global",
			"leader",
			"next",
			"navigation",
			"approvals",
			"chat",
			"diff",
			"files",
			"editor",
			"board",
			"terminal",
			"palette",
		]);
		const keymap = resolveKeymap();
		expect(keymap.global.command_bar).toEqual(["ctrl+p"]);
		expect(keymap.global.toggle_left_sidebar).toEqual([]);
		expect(keymap.global.cycle_left_sidebar).toEqual(["ctrl+b"]);
		expect(keymap.global.toggle_right_sidebar).toEqual(["ctrl+n"]);
		expect(keymap.global.focus_approvals).toEqual(["ctrl+a"]);
		expect(keymap.global.select_model).toEqual(["ctrl+m"]);
		expect(keymap.global.toggle_terminal).toEqual(["ctrl+`", "ctrl+space"]);
		expect(keymap.global.focus_composer).toEqual(["i"]);
		expect(keymap.global.next_prefix).toEqual(["]"]);
		expect(keymap.global.toggle_focus_mode).toEqual(["ctrl+f"]);
		expect(keymap.leader.focus_sessions).toEqual(["s"]);
		expect(keymap.leader.focus_projects).toEqual(["p"]);
		expect(keymap.leader.open_board).toEqual(["b"]);
		expect(keymap.leader.focus_chat).toEqual(["c"]);
		expect(keymap.leader.focus_editor).toEqual(["e"]);
		expect(keymap.leader.select_model).toEqual(["m"]);
		expect(keymap.leader.toggle_terminal).toEqual(["`"]);
		expect(keymap.leader.next_attention).toEqual(["!"]);
		expect(keymap.leader.handoff).toEqual(["h"]);
		expect(keymap.leader.toggle_smart_zone).toEqual(["z"]);
		expect(keymap.leader.cycle_left_sidebar).toEqual(["["]);
		expect(keymap.leader.toggle_right_sidebar).toEqual(["]"]);
		expect(keymap.leader.command_bar).toEqual(["k"]);
		expect(keymap.leader.focus_approvals).toEqual(["n"]);
		expect(keymap.leader.focus_files).toEqual(["f"]);
		expect(keymap.leader.open_diff).toEqual(["d"]);
		expect(keymap.leader.open_limits).toEqual(["l"]);
		expect(keymap.leader.center_chat).toEqual(["1"]);
		expect(keymap.leader.center_board).toEqual(["2"]);
		expect(keymap.leader.center_editor).toEqual(["3"]);
		expect(keymap.next.attention).toEqual(["a"]);
		expect(keymap.navigation.new_session).toEqual(["n"]);
		expect(keymap.navigation.register_project).toEqual(["a"]);
		expect(keymap.navigation.toggle_settled).toEqual(["shift+s"]);
		expect(keymap.navigation.settle).toEqual(["s"]);
		expect(keymap.navigation.toggle_section).toEqual(["enter"]);
		expect(keymap.navigation.sidebar_narrow).toEqual(["<"]);
		expect(keymap.navigation.sidebar_widen).toEqual([">"]);
		expect(keymap.navigation.release_worktree).toEqual(["shift+r"]);
		expect(keymap.navigation.discard_worktree).toEqual(["shift+d"]);
		expect(keymap.navigation.release_discard_ignored).toEqual(["shift+i"]);
		expect(keymap.approvals.approve_session).toEqual(["s"]);
		expect(keymap.chat.newline).toEqual(["shift+enter", "alt+enter"]);
		expect(keymap.chat.steer).toEqual(["alt+s"]);
		expect(keymap.chat.abort).toEqual(["ctrl+c"]);
		expect(keymap.chat.select_model).toEqual(["alt+m"]);
		expect(keymap.chat.handoff).toEqual(["shift+h"]);
		expect(keymap.chat.copy_command).toEqual(["y"]);
		expect(keymap.chat.run_command).toEqual(["e"]);
		expect(keymap.diff.next_file).toEqual(["j"]);
		expect(keymap.diff.prev_file).toEqual(["k"]);
		expect(keymap.diff.open_editor).toEqual(["e"]);
		expect(keymap.files.up).toEqual(["u"]);
		expect(keymap.files.open).toEqual(["enter"]);
		expect(keymap.files.open_editor).toEqual(["e"]);
		expect(keymap.editor.open_external).toEqual(["e"]);
		expect(keymap.editor.close).toEqual(["q"]);
		expect(keymap.board.filter).toEqual(["f"]);
		expect(keymap.terminal.run).toEqual(["enter"]);
		expect(keymap.palette.next_scope).toEqual(["tab"]);
		expect(keymap.palette.close).toEqual(["escape"]);
		expect("toggle_permission_mode" in keymap.chat).toBe(false);
		for (const scope of KEYBIND_SCOPES) {
			for (const action of Object.keys(KEYBIND_CATALOG[scope])) {
				expect(keymap[scope][action]).toBeDefined();
			}
		}
		expect(keybindsDoctor(keymap)).toEqual([]);
	});

	test("omitted actions inherit defaults, [] unbinds, and custom lists replace defaults", () => {
		const keymap = resolveKeymap({
			global: { quit: [], command_bar: ["shift+ctrl+P"] },
			chat: { send: ["ctrl+enter"] },
			leader: { focus_files: [] },
		});
		expect(keymap.global.quit).toEqual([]);
		expect(keymap.global.command_bar).toEqual(["ctrl+shift+p"]);
		expect(keymap.global.which_key).toEqual(["space"]);
		expect(keymap.chat.send).toEqual(["ctrl+enter"]);
		expect(keymap.chat.newline).toEqual(["shift+enter", "alt+enter"]);
		expect(keymap.approvals.approve).toEqual(["a"]);
		expect(keymap.leader.focus_files).toEqual([]);
	});

	test("validates scopes, actions, chords and duplicates with dotted keys", () => {
		expect(validateKeybindings(undefined)).toEqual({ ok: true, value: {} });
		expect(validateKeybindings({ nope: {} })).toMatchObject({
			ok: false,
			key: "keybindings.nope",
		});
		expect(validateKeybindings({ global: { nope: ["a"] } })).toMatchObject({
			ok: false,
			key: "keybindings.global.nope",
		});
		expect(validateKeybindings({ global: { quit: ["ctrl++"] } })).toMatchObject({
			ok: false,
			key: "keybindings.global.quit",
		});
		expect(validateKeybindings({ global: { quit: ["N", "shift+n"] } })).toMatchObject({
			ok: false,
			key: "keybindings.global.quit",
		});
		expect(validateKeybindings({ global: { command_bar: ["shift+ctrl+P"] } })).toEqual({
			ok: true,
			value: { global: { command_bar: ["ctrl+shift+p"] } },
		});
	});
});

describe("doctor records", () => {
	test("clashes group all actions sorted in one record", () => {
		const keymap = resolveKeymap({
			global: {
				command_bar: ["ctrl+k"],
				quit: ["ctrl+k"],
				focus_approvals: ["ctrl+k"],
			},
		});
		const findings = keybindsDoctor(keymap);
		expect(findings).toEqual([
			{
				scope: "global",
				chord: "ctrl+k",
				actions: ["command_bar", "focus_approvals", "quit"],
				kind: "clash",
			},
		]);
	});

	test("shadowing lists global actions first, then the scope actions, both sorted", () => {
		const keymap = resolveKeymap({
			global: { focus_approvals: ["a"], command_bar: ["a"] },
			approvals: { deny: ["a"], approve: ["a"] },
			chat: { send: ["shift+enter"] },
		});
		const findings = keybindsDoctor(keymap);
		expect(findings).toEqual([
			{
				scope: "global",
				chord: "a",
				actions: ["command_bar", "focus_approvals"],
				kind: "clash",
			},
			{
				scope: "navigation",
				chord: "a",
				actions: ["command_bar", "focus_approvals", "register_project"],
				kind: "shadowed_by_global",
			},
			{
				scope: "approvals",
				chord: "a",
				actions: ["approve", "deny"],
				kind: "clash",
			},
			{
				scope: "approvals",
				chord: "a",
				actions: ["command_bar", "focus_approvals", "approve", "deny"],
				kind: "shadowed_by_global",
			},
			{
				scope: "chat",
				chord: "shift+enter",
				actions: ["newline", "send"],
				kind: "clash",
			},
		]);
	});

	test("records sort by scope order, chord code point and clash before shadow", () => {
		const keymap = resolveKeymap({
			global: { command_bar: ["a"], quit: ["b"] },
			chat: { send: ["b"], newline: ["a"] },
			approvals: { approve: ["b"], deny: ["b"] },
		});
		const findings = keybindsDoctor(keymap);
		expect(findings.map((finding) => `${finding.scope}:${finding.chord}:${finding.kind}`)).toEqual([
			"navigation:a:shadowed_by_global",
			"approvals:b:clash",
			"approvals:b:shadowed_by_global",
			"chat:a:shadowed_by_global",
			"chat:b:shadowed_by_global",
		]);
	});
});

describe("key chord conversion", () => {
	test("maps legacy and kitty key events to canonical chords", () => {
		expect(chordFromKeyEvent({ name: "return", sequence: "\r" })).toBe("enter");
		expect(chordFromKeyEvent({ name: "return", ctrl: true, sequence: "\r" })).toBe("enter");
		expect(chordFromKeyEvent({ name: "m", ctrl: true })).toBe("ctrl+m");
		expect(chordFromKeyEvent({ name: "space", ctrl: true })).toBe("ctrl+space");
		expect(chordFromKeyEvent({ name: "h", shift: true })).toBe("shift+h");
		expect(chordFromKeyEvent({ name: "<" })).toBe("<");
		expect(chordFromKeyEvent({ name: "a", meta: true })).toBe("alt+a");
		expect(chordFromKeyEvent({ name: "!", shift: true })).toBe("!");
		expect(chordFromKeyEvent({ name: "`", ctrl: true })).toBe("ctrl+`");
	});
});

describe("display sanitizer", () => {
	const payload = "ok\x1b]52;c;QQ==\x07 \x1b[2Kbad\u202Eevil\x9b31m end";

	test("removes escape sequences, controls and bidi controls", () => {
		expect(sanitizeDisplay(payload)).toBe("ok bad evil end");
		expect(sanitizeDisplay(`a\u0001b\u007fc\u0085d\ne\tf`)).toBe("abcd\ne\tf");
		expect(sanitizeDisplay("\u2066a\u2069b\u202a\u202eb")).toBe(" a b  b");
		expect(sanitizeDisplay("x\x1bPdcs\x1b\\y\x1b_apc\x1b\\z\x1b^pm\x1b\\w\x1bXsos\x1b\\!")).toBe("xyzw!");
		expect(sanitizeDisplay("a\x1b]unterminated\nb")).toBe("a\nb");
		const capped = sanitizeDisplay(`a\x1b]${"q".repeat(4100)}`);
		expect(capped.startsWith("a")).toBe(true);
		expect(capped.endsWith("q")).toBe(true);
		expect(capped.length).toBeLessThan(20);
	});

	test("stateful sanitizer gives the same text for every two-chunk byte split", () => {
		const bytes = new TextEncoder().encode(payload);
		const expected = sanitizeDisplay(payload);
		for (let split = 0; split <= bytes.byteLength; split += 1) {
			const sanitizer = createDisplaySanitizer();
			const output =
				sanitizer.push(bytes.slice(0, split)) +
				sanitizer.push(bytes.slice(split)) +
				sanitizer.flush();
			expect(output).toBe(expected);
		}
	});
});

describe("layout breakpoints", () => {
	const base = {
		left: { mode: "expanded" as const, width: 26 },
		right: { mode: "expanded" as const, width: 42 },
		center: { tab: "chat" as const },
		editor: { open: false, splitOpen: false },
	};

	test("desktop with the split open clamps sidebars to 24 and 32", () => {
		const layout = layoutFor(148, { ...base, editor: { open: true, splitOpen: true } });
		expect(layout.breakpoint).toBe("desktop");
		expect(layout.left.width).toBe(24);
		expect(layout.right.width).toBe(32);
		expect(layout.center.width).toBe(92);
		expect(layout.center.editor).toBe("split");
		expect(layout.center.splitOpen).toBe(true);
		expect(layout.smartZone).toBe("icon");
	});

	test("ultrawide keeps stored widths and restores them after narrower widths", () => {
		const layout = layoutFor(184, base);
		expect(layout.left.width).toBe(26);
		expect(layout.right.width).toBe(42);
		expect(layout.breakpoint).toBe("ultrawide");
		expect(layout.smartZone).toBe("expanded");
		expect(layout.center.editor).toBe("split");
	});

	test("120 with split open keeps Center at 64; without split shrinks right to 28", () => {
		const split = layoutFor(120, { ...base, editor: { open: true, splitOpen: true } });
		expect(split.left.width).toBe(24);
		expect(split.right.width).toBe(32);
		expect(split.center.width).toBe(64);
		const wide = layoutFor(120, {
			left: { mode: "expanded", width: 42 },
			right: { mode: "expanded", width: 60 },
			editor: { open: false, splitOpen: false },
		});
		expect(wide.left.width).toBe(42);
		expect(wide.right.width).toBe(28);
		expect(wide.center.width).toBe(50);
		const spaced = layoutFor(160, {
			left: { mode: "expanded", width: 42 },
			right: { mode: "expanded", width: 60 },
			editor: { open: true, splitOpen: true },
		});
		expect(spaced.left.width).toBe(42);
		expect(spaced.right.width).toBe(28);
		expect(spaced.center.width).toBe(90);
	});

	test("laptop and half-screen use rail, drawers and tabs", () => {
		const laptop = layoutFor(106, base);
		expect(laptop.breakpoint).toBe("laptop");
		expect(laptop.left.mode).toBe("rail");
		expect(laptop.left.width).toBe(5);
		expect(laptop.right.drawer).toBe(true);
		expect(laptop.right.width).toBe(42);
		expect(laptop.center.editor).toBe("tab");
		expect(laptop.center.width).toBe(101);
		const half = layoutFor(78, base);
		expect(half.breakpoint).toBe("half");
		expect(half.left.drawer).toBe(true);
		expect(half.right.drawer).toBe(true);
		expect(half.right.width).toBe(42);
		expect(half.smartZone).toBe("icon");
		expect(half.statusBar).toBe("compact");
		expect(half.center.width).toBe(78);
	});
});

describe("background resolution", () => {
	test("resolves off, theme and hex modes", () => {
		const palette = { bg: "#1e1e2e" };
		expect(resolveBackground("off", palette)).toBeNull();
		expect(resolveBackground("theme", palette)).toBe("#1e1e2e");
		expect(resolveBackground("#1A1B26", palette)).toBe("#1a1b26");
	});
});

import {
	contextFromUsage,
	contextZone,
	deriveAgentState,
} from "../src/index";

describe("agent states", () => {
	const now = "2026-12-30T12:00:00.000Z";
	test("derives states in the documented first-match order", () => {
		expect(deriveAgentState({ closed: true, pendingApprovals: 2 })).toBe("idle");
		expect(deriveAgentState({ pendingApprovals: 1, settled: true })).toBe("needs_input");
		expect(
			deriveAgentState({
				activeTurn: { status: "running", lastActivityAt: "2026-12-30T11:58:01.000Z" },
				now,
				silentAfterSeconds: 120,
			}),
		).toBe("working");
		expect(
			deriveAgentState({
				activeTurn: { status: "queued", lastActivityAt: "2026-12-30T11:57:59.000Z" },
				now,
				silentAfterSeconds: 120,
			}),
		).toBe("silent");
		expect(
			deriveAgentState({
				activeTurn: { status: "running", lastActivityAt: "2026-12-30T11:50:00.000Z" },
				settled: true,
				now,
				silentAfterSeconds: 120,
			}),
		).toBe("silent");
		expect(deriveAgentState({ settled: true, lastFinishedTurn: { status: "confirmed" } })).toBe("idle");
		expect(deriveAgentState({ lastFinishedTurn: { status: "confirmed" } })).toBe("done");
		for (const reason of [
			"executor_lost",
			"provider_failed",
			"provider_not_configured",
			"provider_auth_expired",
			"daemon_restart",
			"approval_delivery_failed",
			"worktree_lost",
		]) {
			expect(
				deriveAgentState({ lastFinishedTurn: { status: "interrupted", errorReason: reason } }),
			).toBe("errored");
		}
		expect(
			deriveAgentState({ lastFinishedTurn: { status: "interrupted", errorReason: "aborted" } }),
		).toBe("idle");
		expect(
			deriveAgentState({ lastFinishedTurn: { status: "interrupted", errorReason: "session_closed" } }),
		).toBe("idle");
		expect(deriveAgentState({})).toBe("idle");
	});

	test("derives context zones at the 40 and 70 boundaries", () => {
		expect(contextZone(39)).toBe("smart");
		expect(contextZone(40)).toBe("warm");
		expect(contextZone(70)).toBe("warm");
		expect(contextZone(71)).toBe("dumb");
		expect(
			contextFromUsage({ input: 50000, cacheRead: 20000, cacheWrite: 5000, output: 5000 }, 200000),
		).toEqual({ tokens: 80000, window: 200000, percent: 40, zone: "warm" });
		expect(contextFromUsage({ input: 79999, output: 0, cacheRead: 0, cacheWrite: 0 }, 200000)).toEqual({
			tokens: 79999,
			window: 200000,
			percent: 39,
			zone: "smart",
		});
		expect(contextFromUsage({ input: 142000 }, 200000)).toEqual({
			tokens: 142000,
			window: 200000,
			percent: 71,
			zone: "dumb",
		});
		expect(contextFromUsage({ input: 10 }, 0)).toBeNull();
		expect(contextFromUsage(null, 200000)).toBeNull();
	});
});

import { rankPaletteItems } from "../src/index";

describe("palette fuzzy ranking", () => {
	test("empty query keeps catalog order and brd ranks Board before Diff", () => {
		const items = [
			{ label: "Abrir Diff na direita" },
			{ label: "Abrir Board Unificado (Todos os projetos)" },
			{ label: "Trocar modelo" },
		];
		expect(rankPaletteItems(items, "")).toEqual(items);
		expect(rankPaletteItems(items, "brd").map((item) => item.label)).toEqual([
			"Abrir Board Unificado (Todos os projetos)",
			"Abrir Diff na direita",
		]);
		expect(rankPaletteItems(items, "xyz")).toEqual([]);
	});

	test("prefers word-start and consecutive matches then shorter label", () => {
		const items = [
			{ label: "Nova sessão" },
			{ label: "Registrar projeto" },
			{ label: "Assentar sessão" },
		];
		expect(rankPaletteItems(items, "ses").map((item) => item.label)).toEqual([
			"Nova sessão",
			"Assentar sessão",
		]);
	});
});

import { nextAttention } from "../src/index";

describe("fleet jump", () => {
	test("orders needs_input before errored then lastActiveAt ascending and wraps", () => {
		const sessions = [
			{ id: "A", agentState: "needs_input", lastActiveAt: "2026-12-30T10:00:00.000Z" },
			{ id: "B", agentState: "errored", lastActiveAt: "2026-12-30T09:00:00.000Z" },
			{ id: "C", agentState: "needs_input", lastActiveAt: "2026-12-30T08:00:00.000Z" },
			{ id: "D", agentState: "working", lastActiveAt: "2026-12-30T07:00:00.000Z" },
		];
		expect(nextAttention(sessions, "A")?.id).toBe("B");
		expect(nextAttention(sessions, "B")?.id).toBe("C");
		expect(nextAttention(sessions, "C")?.id).toBe("A");
		expect(nextAttention([sessions[1]!, sessions[0]!], "A")?.id).toBe("B");
		expect(nextAttention([sessions[1]!, sessions[0]!], "B")?.id).toBe("A");
		expect(nextAttention([], "A")).toBeNull();
		expect(nextAttention([sessions[3]!], "A")).toBeNull();
		expect(
			nextAttention(
				[
					{ id: "A", agentState: "needs_input", lastActiveAt: "2026-12-30T10:00:00.000Z", settled: true },
					{ id: "B", agentState: "errored", lastActiveAt: "2026-12-30T09:00:00.000Z" },
				],
				"A",
			)?.id,
		).toBe("B");
	});
});
