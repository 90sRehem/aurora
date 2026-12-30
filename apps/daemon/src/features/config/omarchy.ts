import { statSync } from "node:fs";
import { join } from "node:path";
import {
	ThemeManifestSchema,
	type ThemeManifest,
	type ThemePalette,
} from "@aurora/contracts";
import type { AuroraPaths } from "@aurora/runner";
import { readBoundedRegularFile } from "./read-safe";

export const OMARCHY_MANIFEST_MAX_BYTES = 65536;

export type OmarchyReadState =
	| { readonly kind: "valid"; readonly manifest: ThemeManifest }
	| { readonly kind: "missing_dir" }
	| { readonly kind: "missing_file" }
	| { readonly kind: "invalid"; readonly message: string };

function lowerPalette(palette: ThemePalette): ThemePalette {
	const result = {} as Record<keyof ThemePalette, string>;
	for (const [key, value] of Object.entries(palette)) {
		result[key as keyof ThemePalette] = value.toLowerCase();
	}
	return result;
}

export function readOmarchyManifest(paths: AuroraPaths): OmarchyReadState {
	const currentDir = join(paths.omarchyStateDir, "current");
	try {
		const stats = statSync(currentDir);
		if (!stats.isDirectory()) {
			return { kind: "missing_dir" };
		}
	} catch {
		return { kind: "missing_dir" };
	}
	const manifestPath = join(currentDir, "theme", "aurora.json");
	const read = readBoundedRegularFile(manifestPath, OMARCHY_MANIFEST_MAX_BYTES);
	if (read.kind === "missing") {
		return { kind: "missing_file" };
	}
	if (read.kind === "not_regular_file") {
		return { kind: "invalid", message: "Omarchy theme file is not a regular file." };
	}
	if (read.kind === "too_large") {
		return { kind: "invalid", message: "Omarchy theme file is too large." };
	}
	if (read.kind === "error") {
		return { kind: "invalid", message: "Omarchy theme file could not be read." };
	}
	if (/\{\{[\s\S]*?\}\}/.test(read.text)) {
		return { kind: "invalid", message: "Omarchy theme contains unresolved template variables." };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(read.text);
	} catch {
		return { kind: "invalid", message: "Omarchy theme file is not valid JSON." };
	}
	const validated = ThemeManifestSchema.safeParse(parsed);
	if (!validated.success) {
		return { kind: "invalid", message: "Omarchy theme manifest is invalid." };
	}
	return {
		kind: "valid",
		manifest: {
			name: "omarchy",
			mode: validated.data.mode,
			palette: lowerPalette(validated.data.palette),
		},
	};
}
