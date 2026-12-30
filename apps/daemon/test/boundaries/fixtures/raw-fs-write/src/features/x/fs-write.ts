import { writeFileSync } from "node:fs";

export function bad(): void {
	writeFileSync("/tmp/aurora-fixture.txt", "x");
}
