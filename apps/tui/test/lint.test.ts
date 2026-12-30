import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const srcRoot = join(import.meta.dir, "../src");

function walk(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		const stats = statSync(full);
		if (stats.isDirectory()) {
			files.push(...walk(full));
		} else {
			files.push(full);
		}
	}
	return files;
}

const files = walk(srcRoot);
const sourceFiles = files.map((path) => ({
	absolute: path,
	relative: relative(srcRoot, path).replaceAll("\\", "/"),
	text: readFileSync(path, "utf8"),
}));

const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsl\(|RGBA\.fromHex|RGBA\.fromInts|parseColor/;
const NAMED_COLORS =
	"aliceblue|antiquewhite|aqua|aquamarine|azure|beige|bisque|black|blanchedalmond|blue|blueviolet|brown|burlywood|cadetblue|chartreuse|chocolate|coral|cornflowerblue|cornsilk|crimson|cyan|darkblue|darkcyan|darkgoldenrod|darkgray|darkgreen|darkgrey|darkkhaki|darkmagenta|darkolivegreen|darkorange|darkorchid|darkred|darksalmon|darkseagreen|darkslateblue|darkslategray|darkslategrey|darkturquoise|darkviolet|deeppink|deepskyblue|dimgray|dimgrey|dodgerblue|firebrick|floralwhite|forestgreen|fuchsia|gainsboro|ghostwhite|gold|goldenrod|gray|green|greenyellow|grey|honeydew|hotpink|indianred|indigo|ivory|khaki|lavender|lavenderblush|lawngreen|lemonchiffon|lightblue|lightcoral|lightcyan|lightgoldenrodyellow|lightgray|lightgreen|lightgrey|lightpink|lightsalmon|lightseagreen|lightskyblue|lightslategray|lightslategrey|lightsteelblue|lightyellow|lime|limegreen|linen|magenta|maroon|mediumaquamarine|mediumblue|mediumorchid|mediumpurple|mediumseagreen|mediumslateblue|mediumspringgreen|mediumturquoise|mediumvioletred|midnightblue|mintcream|mistyrose|moccasin|navajowhite|navy|oldlace|olive|olivedrab|orange|orangered|orchid|palegoldenrod|palegreen|paleturquoise|palevioletred|papayawhip|peachpuff|peru|pink|plum|powderblue|purple|rebeccapurple|red|rosybrown|royalblue|saddlebrown|salmon|sandybrown|seagreen|seashell|sienna|silver|skyblue|slateblue|slategray|slategrey|snow|springgreen|steelblue|tan|teal|thistle|tomato|turquoise|violet|wheat|white|whitesmoke|yellow|yellowgreen|transparent";
const NAMED_COLOR_RE = new RegExp(`["'](?:${NAMED_COLORS})["']`, "i");

const ALLOWED_EFFECT_FILES = [
	/^shared\/lib\/use-[^/]+\.tsx?$/,
	/^features\/[^/]+\/model\/use-[^/]+\.tsx?$/,
];

const LAYER_RANK: Record<string, number> = {
	shared: 0,
	entities: 1,
	features: 2,
	widgets: 3,
	app: 4,
};

function layerOf(path: string): string {
	const first = path.split("/")[0] ?? "";
	return first in LAYER_RANK ? first : "root";
}

function sliceOf(path: string): string {
	const segments = path.split("/");
	return segments.length >= 3 ? `${segments[0]}/${segments[1]}` : "";
}

function resolveRelative(from: string, specifier: string): string {
	const segments = from.split("/").slice(0, -1);
	for (const part of specifier.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	return segments.join("/");
}

function resolveTarget(resolved: string, known: ReadonlySet<string>): string {
	if (resolved.endsWith(".ts") || resolved.endsWith(".tsx")) return resolved;
	for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
		const candidate = `${resolved}${suffix}`;
		if (known.has(candidate)) return candidate;
	}
	return resolved;
}

describe("colour literals", () => {
	test("no hex, colour function or RGBA helper appears under src", () => {
		const violations: string[] = [];
		for (const file of sourceFiles) {
			if (COLOR_LITERAL.test(file.text)) {
				violations.push(file.relative);
			}
		}
		expect(violations).toEqual([]);
	});

	test("no named colour literal reaches a colour prop", () => {
		const violations: string[] = [];
		for (const file of sourceFiles) {
			if (NAMED_COLOR_RE.test(file.text)) {
				violations.push(file.relative);
			}
		}
		expect(violations).toEqual([]);
	});
});

describe("react effects and FSD hygiene", () => {
	test("every file and directory under src is kebab-case", () => {
		const violations: string[] = [];
		for (const absolute of files) {
			const rel = relative(srcRoot, absolute).replaceAll("\\", "/");
			for (const segment of rel.split("/")) {
				if (!/^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:ts|tsx))?$/.test(segment)) {
					violations.push(rel);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	test("no type of any appears under src", () => {
		const violations = sourceFiles
			.filter((file) => /\bany\b/.test(file.text))
			.map((file) => file.relative);
		expect(violations).toEqual([]);
	});

	test("useEffect, useLayoutEffect and useInsertionEffect only live in external hooks with a header", () => {
		const violations: string[] = [];
		const pattern =
			/\b(useEffect|useLayoutEffect|useInsertionEffect)\b|\bReact\s*\.\s*use(?:Layout|Insertion)?Effect\b/;
		for (const file of sourceFiles) {
			if (!pattern.test(file.text)) continue;
			const allowed = ALLOWED_EFFECT_FILES.some((rule) => rule.test(file.relative));
			if (!allowed) {
				violations.push(`${file.relative}: effect outside allowed hook path`);
				continue;
			}
			const firstLine = file.text.split("\n")[0] ?? "";
			if (!firstLine.startsWith("// external: ")) {
				violations.push(`${file.relative}: missing // external: header`);
			}
		}
		expect(violations).toEqual([]);
	});

	test("relative imports only point downward and through slice index facades", () => {
		const known = new Set(sourceFiles.map((file) => file.relative));
		const violations: string[] = [];
		for (const file of sourceFiles) {
			const importPattern = /\bfrom\s*["']([^"']+)["']/g;
			for (const match of file.text.matchAll(importPattern)) {
				const specifier = match[1];
				if (specifier === undefined || !specifier.startsWith(".")) continue;
				const resolved = resolveTarget(resolveRelative(file.relative, specifier), known);
				const sourceLayer = layerOf(file.relative);
				const targetLayer = layerOf(resolved);
				if (sourceLayer === "root" || targetLayer === "root") continue;
				if (LAYER_RANK[targetLayer]! > LAYER_RANK[sourceLayer]!) {
					violations.push(`${file.relative} -> ${resolved}: upward import`);
					continue;
				}
				const sourceSlice = sliceOf(file.relative);
				const targetSlice = sliceOf(resolved);
				if (sourceLayer === targetLayer && sourceSlice !== "" && targetSlice !== "" && sourceSlice !== targetSlice) {
					violations.push(`${file.relative} -> ${resolved}: same-layer slice import`);
					continue;
				}
				if (sourceSlice !== targetSlice && targetSlice !== "") {
					const facade = targetLayer === "root" ? resolved : `${targetSlice}/index.ts`;
					if (resolved !== facade && resolved !== `${targetSlice}/index.tsx`) {
						violations.push(`${file.relative} -> ${resolved}: import through slice index instead`);
					}
				}
			}
		}
		expect(violations).toEqual([]);
	});
});
