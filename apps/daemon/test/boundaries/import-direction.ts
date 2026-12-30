import {
	hasSliceDepth,
	LAYER_ORDER,
	layerOf,
	readImportSpecifiers,
	sliceOf,
	type SourceFile,
} from "./source-tree";

export type ImportRule =
	| "upward-import"
	| "same-layer-import"
	| "shared-imports-slice"
	| "slice-facade"
	| "reexport-leak";

export type ImportViolation = {
	readonly file: string;
	readonly specifier: string;
	readonly resolved: string;
	readonly rule: ImportRule;
	readonly detail: string;
};

export function resolveRelative(fromFile: string, specifier: string): string | null {
	if (!specifier.startsWith(".")) {
		return null;
	}
	const segments = fromFile.split("/").slice(0, -1);
	for (const part of specifier.split("/")) {
		if (part === "" || part === ".") {
			continue;
		}
		if (part === "..") {
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	return segments.join("/");
}

export function resolveTarget(resolved: string, known: ReadonlySet<string>): string {
	if (resolved.endsWith(".ts")) {
		return resolved;
	}
	const asFile = `${resolved}.ts`;
	if (known.has(asFile)) {
		return asFile;
	}
	return `${resolved}/index.ts`;
}

function checkOne(
	file: SourceFile,
	specifier: string,
	resolved: string,
	known: ReadonlySet<string>,
): ImportViolation | null {
	if (resolved === "app/fact-registry.ts" && file.path === "app/fact-registry.ts") {
		return null;
	}
	const sourceLayer = layerOf(file.path);
	const targetLayer = layerOf(resolved);
	if (sourceLayer === "root" || targetLayer === "root") {
		return null;
	}
	if (sourceLayer === "shared" && targetLayer !== "shared") {
		return {
			file: file.path,
			specifier,
			resolved,
			rule: "shared-imports-slice",
			detail: `"${file.path}" is shared and may not import ${targetLayer} slice "${resolved}".`,
		};
	}
	if (LAYER_ORDER[targetLayer] > LAYER_ORDER[sourceLayer]) {
		return {
			file: file.path,
			specifier,
			resolved,
			rule: "upward-import",
			detail: `"${file.path}" is ${sourceLayer} and may not import upward into ${targetLayer} ("${resolved}").`,
		};
	}
	if (sourceLayer === targetLayer) {
		const sourceSlice = sliceOf(file.path);
		const targetSlice = sliceOf(resolved);
		if (hasSliceDepth(file.path) && hasSliceDepth(resolved) && sourceSlice !== targetSlice) {
			return {
				file: file.path,
				specifier,
				resolved,
				rule: "same-layer-import",
				detail: `"${file.path}" and "${resolved}" are different ${sourceLayer} slices; slices of one layer never import each other.`,
			};
		}
	}
	const sourceSlice = sliceOf(file.path);
	const targetSlice = sliceOf(resolved);
	if (hasSliceDepth(resolved) && sourceSlice !== targetSlice) {
		if (resolved !== `${targetSlice}/index.ts`) {
			return {
				file: file.path,
				specifier,
				resolved,
				rule: "slice-facade",
				detail: `"${file.path}" reaches ${resolved}; import ${targetSlice}/index.ts instead.`,
			};
		}
	}
	void known;
	return null;
}

export function checkImportDirection(files: readonly SourceFile[]): readonly ImportViolation[] {
	const violations: ImportViolation[] = [];
	const known = new Set(files.map((file) => file.path));
	for (const file of files) {
		for (const specifier of readImportSpecifiers(file.text)) {
			const relative = resolveRelative(file.path, specifier);
			if (relative === null) {
				continue;
			}
			const resolved = resolveTarget(relative, known);
			const violation = checkOne(file, specifier, resolved, known);
			if (violation !== null) {
				violations.push(violation);
			}
		}
	}
	return violations;
}

type ExportSource = {
	readonly specifier: string;
	readonly index: number;
};

function readExportFroms(text: string): readonly ExportSource[] {
	const results: ExportSource[] = [];
	const pattern =
		/\bexport\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[\s\S]*?\})\s+from\s*['"]([^'"]+)['"]/g;
	for (const match of text.matchAll(pattern)) {
		const specifier = match[1];
		if (specifier !== undefined && match.index !== undefined) {
			results.push({ specifier, index: match.index });
		}
	}
	return results;
}

export function checkReexportLeaks(files: readonly SourceFile[]): readonly ImportViolation[] {
	const violations: ImportViolation[] = [];
	const byPath = new Map(files.map((file) => [file.path, file]));
	const known = new Set(files.map((file) => file.path));

	for (const file of files) {
		const isSliceIndex = hasSliceDepth(file.path) && file.path.endsWith("/index.ts");
		const isLayerBarrel = !hasSliceDepth(file.path) && file.path.endsWith("/index.ts");
		if (!isSliceIndex && !isLayerBarrel) {
			continue;
		}
		const sourceSlice = sliceOf(file.path);
		const visited = new Set<string>();
		const queue: string[] = [file.path];
		while (queue.length > 0) {
			const currentPath = queue.shift();
			if (currentPath === undefined || visited.has(currentPath)) {
				continue;
			}
			visited.add(currentPath);
			const current = byPath.get(currentPath);
			if (current === undefined) {
				continue;
			}
			for (const exported of readExportFroms(current.text)) {
				const relative = resolveRelative(currentPath, exported.specifier);
				if (relative === null) {
					continue;
				}
				const resolved = resolveTarget(relative, known);
				const targetSlice = sliceOf(resolved);
				if (hasSliceDepth(resolved) && targetSlice !== sourceSlice) {
					if (resolved !== `${targetSlice}/index.ts`) {
						violations.push({
							file: file.path,
							specifier: exported.specifier,
							resolved,
							rule: "reexport-leak",
							detail: `"${file.path}" re-exports internal "${resolved}" belonging to slice "${targetSlice}".`,
						});
					}
					continue;
				}
				if (resolved !== file.path && hasSliceDepth(resolved) && targetSlice === sourceSlice) {
					queue.push(resolved);
				} else if (resolved !== file.path && !hasSliceDepth(resolved)) {
					queue.push(resolved);
				}
			}
		}
	}
	return violations;
}
