import { writeFileSync as w } from "node:fs";

export function bad(): void {
	w("/tmp/aurora-fixture.txt", "x");
}
