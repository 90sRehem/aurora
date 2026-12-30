export function resolveBackground(
	mode: string,
	palette: { readonly bg: string },
): string | null {
	if (mode === "off") {
		return null;
	}
	if (mode === "theme") {
		return palette.bg;
	}
	return mode.toLowerCase();
}
