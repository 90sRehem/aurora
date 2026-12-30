import { describe, expect, test } from "bun:test";
import {
	KEYBIND_CATALOG,
	keybindsDoctor,
	parseChord,
	resolveBackground,
	resolveKeymap,
	validateKeybindings,
} from "../src/index";

describe("chord grammar", () => {
	test("canonicalizes modifiers and letter case", () => {
		expect(parseChord("shift+ctrl+P")).toBe("ctrl+shift+p");
		expect(parseChord("N")).toBe("shift+n");
		expect(parseChord("shift+N")).toBe("shift+n");
		expect(parseChord("Ctrl+Enter")).toBe("ctrl+enter");
		expect(parseChord("ctrl+plus")).toBe("ctrl+plus");
		expect(parseChord("super+alt+9")).toBe("alt+super+9");
	});

	test("rejects malformed chords", () => {
		for (const chord of ["ctrl++", "ctrl+ctrl+a", "ctrl+", "hyper+a", "F13", ""]) {
			expect(parseChord(chord)).toBeNull();
		}
	});
});

describe("keymap resolution", () => {
	test("default keymap binds every catalog action and produces no doctor finding", () => {
		const keymap = resolveKeymap();
		for (const scope of Object.keys(KEYBIND_CATALOG) as Array<
			keyof typeof KEYBIND_CATALOG
		>) {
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
		});
		expect(keymap.global.quit).toEqual([]);
		expect(keymap.global.command_bar).toEqual(["ctrl+shift+p"]);
		expect(keymap.global.which_key).toEqual(["space"]);
		expect(keymap.chat.send).toEqual(["ctrl+enter"]);
		expect(keymap.chat.newline).toEqual(["shift+enter"]);
		expect(keymap.approvals.approve).toEqual(["a"]);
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
			"approvals:b:clash",
			"approvals:b:shadowed_by_global",
			"chat:a:shadowed_by_global",
			"chat:b:shadowed_by_global",
		]);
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
