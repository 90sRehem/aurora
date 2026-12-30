import { spawn } from "bun";

export function bad(): void {
	spawn(["true"]);
}
