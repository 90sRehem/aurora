import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SourceFile = {
	readonly path: string;
	readonly text: string;
};

export type Layer = "app" | "features" | "entities" | "shared" | "root";

export const LAYER_ORDER: Readonly<Record<Layer, number>> = {
	shared: 1,
	entities: 2,
	features: 3,
	app: 4,
	root: 0,
};

export function layerOf(path: string): Layer {
	const first = path.split("/")[0];
	if (first === "app" || first === "features" || first === "entities" || first === "shared") {
		return first;
	}
	return "root";
}

// A slice is a directory under a layer. Files directly under a layer (for example
// shared/errors.ts or app/fact-registry.ts) belong to the layer kernel, not a slice.
export function sliceOf(path: string): string {
	const segments = path.split("/");
	if (segments.length >= 3) {
		return `${segments[0]}/${segments[1]}`;
	}
	return segments[0] ?? "root";
}

export function hasSliceDepth(path: string): boolean {
	return path.split("/").length >= 3;
}

export function loadSourceTree(root: string, exclude: readonly string[] = []): readonly SourceFile[] {
	const files: SourceFile[] = [];

	function excluded(path: string): boolean {
		return exclude.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
	}

	function walk(directory: string): void {
		const entries = readdirSync(join(root, directory), { withFileTypes: true });
		for (const entry of entries) {
			const path = directory === "" ? entry.name : `${directory}/${entry.name}`;
			if (excluded(path)) {
				continue;
			}
			if (entry.isDirectory()) {
				walk(path);
				continue;
			}
			if (entry.name.endsWith(".ts")) {
				files.push({ path, text: readFileSync(join(root, path), "utf8") });
			}
		}
	}

	walk("");
	return files.toSorted((left, right) => left.path.localeCompare(right.path));
}

export function readImportSpecifiers(text: string): readonly string[] {
	const specifiers: string[] = [];
	const patterns: readonly RegExp[] = [
		/\bfrom\s*['"]([^'"]+)['"]/g,
		/\bimport\s*['"]([^'"]+)['"]/g,
		/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
	];
	for (const pattern of patterns) {
		for (const match of text.matchAll(pattern)) {
			const specifier = match[1];
			if (specifier !== undefined) {
				specifiers.push(specifier);
			}
		}
	}
	return specifiers;
}

export function stripCommentsAndStrings(text: string): string {
	const output: string[] = [];
	let index = 0;
	while (index < text.length) {
		const character = text[index] ?? "";
		const next = text[index + 1] ?? "";
		if (character === "/" && next === "/") {
			const end = text.indexOf("\n", index);
			const stop = end === -1 ? text.length : end;
			output.push(" ".repeat(stop - index));
			index = stop;
			continue;
		}
		if (character === "/" && next === "*") {
			const end = text.indexOf("*/", index + 2);
			const stop = end === -1 ? text.length : end + 2;
			output.push(text.slice(index, stop).replace(/[^\n]/g, " "));
			index = stop;
			continue;
		}
		if (character === '"' || character === "'" || character === "`") {
			const quote = character;
			let cursor = index + 1;
			output.push(" ");
			while (cursor < text.length) {
				const current = text[cursor] ?? "";
				if (current === "\\") {
					const escaped = text[cursor + 1] ?? "";
					output.push(" ");
					output.push(escaped === "\n" ? "\n" : " ");
					cursor += 2;
					continue;
				}
				output.push(current === "\n" ? "\n" : " ");
				cursor += 1;
				if (current === quote) {
					break;
				}
			}
			index = cursor;
			continue;
		}
		output.push(character);
		index += 1;
	}
	return output.join("");
}
