import { writeFileSync } from "node:fs";

export function bad(path: string): void {
	writeFileSync(path, "x");
}
