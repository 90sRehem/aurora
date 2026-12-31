import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAuroraPaths } from "@aurora/runner";
import { testRoot, runCli } from "./support";

function hasControlCharacters(text: string): boolean {
	for (const character of text) {
		const code = character.codePointAt(0) ?? 0;
		if (code <= 0x1f && code !== 0x0a && code !== 0x09) {
			return true;
		}
		if (code >= 0x7f && code <= 0x9f) {
			return true;
		}
	}
	return false;
}

describe("aurora keybinds doctor", () => {
	test("missing config prints default bindings and exits 0", async () => {
		const configDir = join(testRoot(), "doctor-default");
		const env = { ...process.env, AURORA_CONFIG_DIR: configDir };
		const result = await runCli(["keybinds", "doctor"], { env });
		expect(result.code).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain("[global]");
		expect(result.stdout).toContain("command_bar = ctrl+p");
		expect(result.stdout).toContain("quit = q");
		expect(result.stdout).toContain("[approvals]");
		expect(result.stdout).toContain("approve = a");
		expect(result.stdout).toContain("[chat]");
		expect(result.stdout).toContain("newline = shift+enter, alt+enter");
		expect(result.stdout).not.toContain("clash");
		expect(result.stdout).not.toContain("shadowed_by_global");
	});

	test("reports clashes and global shadows deterministically and exits 1", async () => {
		const configPath = join(testRoot(), "doctor-findings.toml");
		writeFileSync(
			configPath,
			[
				"[keybindings.global]",
				'command_bar = ["ctrl+k"]',
				'quit = ["ctrl+k"]',
				'focus_approvals = ["ctrl+k"]',
				'which_key = ["a"]',
				"",
				"[keybindings.approvals]",
				'approve = ["ctrl+k"]',
				'deny = ["a"]',
				"",
				"[keybindings.chat]",
				'send = ["a"]',
			].join("\n"),
			"utf8",
		);
		const env = { ...process.env, AURORA_CONFIG_DIR: join(testRoot(), "doctor-config") };
		const first = await runCli(["keybinds", "doctor", "--config", configPath], { env });
		const second = await runCli(["keybinds", "doctor", "--config", configPath], { env });
		expect(first.code).toBe(1);
		expect(second.stdout).toBe(first.stdout);
		expect(first.stdout).toContain("[global]");
		expect(first.stdout).toContain("quit = ctrl+k");
		expect(first.stdout).toContain(
			"clash scope=global chord=ctrl+k actions=command_bar, focus_approvals, quit",
		);
		expect(first.stdout).toContain(
			"shadowed_by_global scope=approvals chord=ctrl+k actions=command_bar, focus_approvals, quit, approve",
		);
		expect(first.stdout).toContain(
			"shadowed_by_global scope=chat chord=a actions=which_key, send",
		);
		const lines = first.stdout.trimEnd().split("\n");
		const findings = lines.filter((line) => !line.startsWith("[") && !line.includes(" = "));
		expect(findings).toEqual([
			"clash scope=global chord=ctrl+k actions=command_bar, focus_approvals, quit",
			"shadowed_by_global scope=navigation chord=a actions=which_key, register_project",
			"shadowed_by_global scope=approvals chord=a actions=which_key, deny",
			"shadowed_by_global scope=approvals chord=ctrl+k actions=command_bar, focus_approvals, quit, approve",
			"shadowed_by_global scope=chat chord=a actions=which_key, send",
		]);
		expect(hasControlCharacters(first.stdout)).toBe(false);
	});

	test("prints key, line and column for invalid files and exits 2", async () => {
		const root = testRoot();
		const syntaxPath = join(root, "doctor-syntax.toml");
		writeFileSync(syntaxPath, 'theme = "x"\n[appearance\nbackground = 1\n', "utf8");
		const syntax = await runCli(["keybinds", "doctor", "--config", syntaxPath]);
		expect(syntax.code).toBe(2);
		const syntaxOutput = `${syntax.stdout}${syntax.stderr}`;
		expect(syntaxOutput).toContain("config_invalid");
		expect(syntaxOutput).toMatch(/line=\d+/);
		expect(syntaxOutput).toMatch(/column=\d+/);

		const keyPath = join(root, "doctor-key.toml");
		writeFileSync(keyPath, 'theme = "dracula"\n', "utf8");
		const key = await runCli(["keybinds", "doctor", "--config", keyPath]);
		expect(key.code).toBe(2);
		const keyOutput = `${key.stdout}${key.stderr}`;
		expect(keyOutput).toContain("config_invalid");
		expect(keyOutput).toContain("key=theme");

		const actionPath = join(root, "doctor-action.toml");
		writeFileSync(actionPath, '[keybindings.global]\nnope = ["a"]\n', "utf8");
		const action = await runCli(["keybinds", "doctor", "--config", actionPath]);
		expect(action.code).toBe(2);
		expect(`${action.stdout}${action.stderr}`).toContain("key=keybindings.global.nope");

		const badChordPath = join(root, "doctor-chord.toml");
		writeFileSync(badChordPath, '[keybindings.global]\nquit = ["ctrl++"]\n', "utf8");
		const badChord = await runCli(["keybinds", "doctor", "--config", badChordPath]);
		expect(badChord.code).toBe(2);
		expect(`${badChord.stdout}${badChord.stderr}`).toContain("key=keybindings.global.quit");

		const controlPath = join(root, "doctor-control.toml");
		writeFileSync(controlPath, 'theme = "x"\nkey\u0007word = 1\n', "utf8");
		const control = await runCli(["keybinds", "doctor", "--config", controlPath]);
		expect(control.code).toBe(2);
		expect(hasControlCharacters(`${control.stdout}${control.stderr}`)).toBe(false);
	});

	test("default config path comes from AURORA_CONFIG_DIR", async () => {
		const configDir = join(testRoot(), "doctor-env");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.toml"),
			'[keybindings.global]\ncommand_bar = ["ctrl+p"]\nquit = ["ctrl+p"]\n',
			"utf8",
		);
		const env = { ...process.env, AURORA_CONFIG_DIR: configDir };
		const result = await runCli(["keybinds", "doctor"], { env });
		expect(result.code).toBe(1);
		expect(result.stdout).toContain(
			"clash scope=global chord=ctrl+p actions=command_bar, quit",
		);
		expect(resolveAuroraPaths(env).configDir).toBe(configDir);
	});
});
